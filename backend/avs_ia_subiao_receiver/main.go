package main

import (
	"bytes"
	"context"
	"fmt"
	"log/slog"
	"mime/multipart"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/assettrackhq/jt808/attach"
)

func env(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func uploadToBackend(client *http.Client, backendURL, token string, up *attach.Upload, f *attach.File) error {
	terminalID := strings.TrimSpace(up.Ident)
	if terminalID == "" {
		terminalID = strings.TrimSpace(up.Terminal)
	}
	if terminalID == "" || strings.TrimSpace(up.AlarmID) == "" {
		return fmt.Errorf("missing terminal or platform alarm id; ident=%q terminal=%q alarm=%q", up.Ident, up.Terminal, up.AlarmID)
	}
	q := url.Values{}
	q.Set("terminal_id", terminalID)
	q.Set("alarm_id", strings.TrimSpace(up.AlarmID))
	q.Set("filename", f.Name)
	q.Set("file_type", strconv.Itoa(int(f.Type)))

	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	part, err := writer.CreateFormFile("file", f.Name)
	if err != nil {
		return err
	}
	if _, err = part.Write(f.Data); err != nil {
		return err
	}
	if err = writer.Close(); err != nil {
		return err
	}

	endpoint := strings.TrimRight(backendURL, "/") + "/api/avs-ia/subiao-ingest?" + q.Encode()
	var lastErr error
	for attempt := 1; attempt <= 5; attempt++ {
		ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
		req, reqErr := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body.Bytes()))
		if reqErr == nil {
			req.Header.Set("Content-Type", writer.FormDataContentType())
			req.Header.Set("X-AVS-IA-FTP-TOKEN", token)
			var resp *http.Response
			resp, reqErr = client.Do(req)
			if reqErr == nil {
				respBody := make([]byte, 4096)
				n, _ := resp.Body.Read(respBody)
				_ = resp.Body.Close()
				if resp.StatusCode >= 200 && resp.StatusCode < 300 {
					cancel()
					slog.Info("[subiao] stored in MyStorage", "terminal", terminalID, "alarm", up.AlarmID, "file", f.Name, "bytes", len(f.Data), "response", string(respBody[:n]))
					return nil
				}
				reqErr = fmt.Errorf("backend returned HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(respBody[:n])))
			}
		}
		cancel()
		lastErr = reqErr
		slog.Error("[subiao] backend ingest attempt failed", "attempt", attempt, "file", f.Name, "error", lastErr)
		time.Sleep(time.Duration(attempt*2) * time.Second)
	}
	return fmt.Errorf("backend ingest failed after retries: %w", lastErr)
}

func main() {
	addr := env("SUBIAO_LISTEN_ADDR", ":6016")
	backendURL := env("BACKEND_URL", "")
	token := env("AVS_IA_INGEST_TOKEN", "")
	if backendURL == "" || token == "" {
		slog.Error("BACKEND_URL and AVS_IA_INGEST_TOKEN are required")
		os.Exit(1)
	}
	client := &http.Client{Timeout: 125 * time.Second}
	srv := attach.New(attach.Config{
		Addr:         addr,
		IdleTimeout:  3 * time.Minute,
		WriteTimeout: 15 * time.Second,
		MaxPacket:    1 << 20,
		MaxFile:      250 << 20,
		MaxFiles:     32,
		MaxUpload:    512 << 20,
		MaxRuns:      8192,
		OnStart: func(up *attach.Upload) {
			slog.Info("[subiao] attachment session started", "terminal", up.Ident, "camera_terminal", up.Terminal, "alarm_id", up.AlarmID, "sign", up.Sign.No(), "declared_files", len(up.Declared))
		},
		OnFile: func(up *attach.Upload, f *attach.File) {
			if !f.Complete() {
				slog.Warn("[subiao] incomplete file not sent to S3", "terminal", up.Ident, "alarm_id", up.AlarmID, "file", f.Name, "received", len(f.Data), "expected", f.Size)
				return
			}
			if f.Type != 0 && f.Type != 2 {
				slog.Warn("[subiao] unsupported attachment type skipped", "terminal", up.Ident, "alarm_id", up.AlarmID, "file", f.Name, "type", f.Type)
				return
			}
			if err := uploadToBackend(client, backendURL, token, up, f); err != nil {
				slog.Error("[subiao] evidence could not be committed to MyStorage", "terminal", up.Ident, "alarm_id", up.AlarmID, "file", f.Name, "error", err)
			}
		},
		OnDone: func(up *attach.Upload, err error) {
			if err != nil {
				slog.Warn("[subiao] attachment session ended with incomplete transfer", "terminal", up.Ident, "alarm_id", up.AlarmID, "error", err)
			} else {
				slog.Info("[subiao] attachment session completed", "terminal", up.Ident, "alarm_id", up.AlarmID)
			}
		},
	})
	slog.Info("SentinelX SuBiao attachment receiver starting", "addr", addr, "backend", backendURL)
	if err := srv.ListenAndServe(); err != nil {
		slog.Error("SuBiao listener stopped", "error", err)
		os.Exit(1)
	}
}
