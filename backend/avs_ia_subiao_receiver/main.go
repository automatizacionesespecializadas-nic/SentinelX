package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"mime/multipart"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/assettrackhq/jt808/attach"
)

type spoolMeta struct {
	TerminalID string `json:"terminal_id"`
	AlarmID    string `json:"alarm_id"`
	Filename   string `json:"filename"`
	FileType   uint8  `json:"file_type"`
}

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
	part, err := writer.CreateFormFile("file", filepath.Base(f.Name))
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
				respBody, readErr := io.ReadAll(io.LimitReader(resp.Body, 4096))
				_ = resp.Body.Close()
				if readErr == nil && resp.StatusCode >= 200 && resp.StatusCode < 300 {
					cancel()
					slog.Info("[subiao] stored in MyStorage", "terminal", terminalID, "alarm", up.AlarmID, "file", f.Name, "bytes", len(f.Data), "response", string(respBody))
					return nil
				}
				if readErr != nil {
					reqErr = readErr
				} else {
					reqErr = fmt.Errorf("backend returned HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(respBody)))
				}
			}
		}
		cancel()
		lastErr = reqErr
		slog.Error("[subiao] backend ingest attempt failed", "attempt", attempt, "file", f.Name, "error", lastErr)
		time.Sleep(time.Duration(attempt*2) * time.Second)
	}
	return fmt.Errorf("backend ingest failed after retries: %w", lastErr)
}

func spoolEvidence(spoolDir string, up *attach.Upload, f *attach.File) error {
	terminalID := strings.TrimSpace(up.Ident)
	if terminalID == "" {
		terminalID = strings.TrimSpace(up.Terminal)
	}
	if terminalID == "" || strings.TrimSpace(up.AlarmID) == "" {
		return fmt.Errorf("cannot spool evidence without terminal_id and alarm_id")
	}
	if err := os.MkdirAll(spoolDir, 0o750); err != nil {
		return err
	}
	sum := sha256.Sum256([]byte(terminalID + "|" + up.AlarmID + "|" + f.Name))
	id := hex.EncodeToString(sum[:])
	dataPath := filepath.Join(spoolDir, id+".bin")
	metaPath := filepath.Join(spoolDir, id+".json")
	dataTmp := dataPath + ".tmp"
	metaTmp := metaPath + ".tmp"
	if err := os.WriteFile(dataTmp, f.Data, 0o640); err != nil {
		return err
	}
	if err := os.Rename(dataTmp, dataPath); err != nil {
		_ = os.Remove(dataTmp)
		return err
	}
	meta, err := json.Marshal(spoolMeta{TerminalID: terminalID, AlarmID: up.AlarmID, Filename: filepath.Base(f.Name), FileType: f.Type})
	if err != nil {
		return err
	}
	if err := os.WriteFile(metaTmp, meta, 0o640); err != nil {
		return err
	}
	if err := os.Rename(metaTmp, metaPath); err != nil {
		_ = os.Remove(metaTmp)
		return err
	}
	slog.Warn("[subiao] evidence durably queued for MyStorage retry", "terminal", terminalID, "alarm", up.AlarmID, "file", f.Name, "bytes", len(f.Data), "spool", dataPath)
	return nil
}

func retrySpool(client *http.Client, backendURL, token, spoolDir string) {
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	for range ticker.C {
		entries, err := filepath.Glob(filepath.Join(spoolDir, "*.json"))
		if err != nil {
			slog.Error("[subiao] spool scan failed", "error", err)
			continue
		}
		for _, metaPath := range entries {
			metaBytes, err := os.ReadFile(metaPath)
			if err != nil {
				slog.Error("[subiao] cannot read spool metadata", "path", metaPath, "error", err)
				continue
			}
			var meta spoolMeta
			if err := json.Unmarshal(metaBytes, &meta); err != nil {
				slog.Error("[subiao] invalid spool metadata", "path", metaPath, "error", err)
				continue
			}
			dataPath := strings.TrimSuffix(metaPath, ".json") + ".bin"
			data, err := os.ReadFile(dataPath)
			if err != nil {
				slog.Error("[subiao] cannot read spooled evidence", "path", dataPath, "error", err)
				continue
			}
			up := &attach.Upload{Ident: meta.TerminalID, AlarmID: meta.AlarmID}
			f := &attach.File{Name: meta.Filename, Type: meta.FileType, Size: uint32(len(data)), Data: data}
			if err := uploadToBackend(client, backendURL, token, up, f); err != nil {
				slog.Error("[subiao] durable retry still failing", "file", meta.Filename, "error", err)
				continue
			}
			_ = os.Remove(metaPath)
			_ = os.Remove(dataPath)
			slog.Info("[subiao] durable spool item delivered and cleared", "terminal", meta.TerminalID, "alarm", meta.AlarmID, "file", meta.Filename)
		}
	}
}

func main() {
	addr := env("SUBIAO_LISTEN_ADDR", ":6016")
	backendURL := env("BACKEND_URL", "")
	token := env("AVS_IA_INGEST_TOKEN", "")
	spoolDir := env("SUBIAO_SPOOL_DIR", "/data/pending")
	if backendURL == "" || token == "" {
		slog.Error("BACKEND_URL and AVS_IA_INGEST_TOKEN are required")
		os.Exit(1)
	}
	if err := os.MkdirAll(spoolDir, 0o750); err != nil {
		slog.Error("persistent spool directory unavailable", "path", spoolDir, "error", err)
		os.Exit(1)
	}
	client := &http.Client{Timeout: 125 * time.Second}
	go retrySpool(client, backendURL, token, spoolDir)
	srv := attach.New(attach.Config{
		Addr:         addr,
		IdleTimeout:  3 * time.Minute,
		WriteTimeout: 15 * time.Second,
		MaxPacket:    1 << 20,
		MaxFile:      128 << 20,
		MaxFiles:     32,
		MaxUpload:    192 << 20,
		MaxRuns:      8192,
		OnStart: func(up *attach.Upload) {
			slog.Info("[subiao] attachment session started", "terminal", up.Ident, "camera_terminal", up.Terminal, "alarm_id", up.AlarmID, "sign", up.Sign.No(), "declared_files", len(up.Declared))
		},
		OnFile: func(up *attach.Upload, f *attach.File) {
			if !f.Complete() {
				panic(fmt.Errorf("incomplete attachment cannot be acknowledged as complete: %s", f.Name))
			}
			if f.Type != 0 && f.Type != 2 {
				slog.Warn("[subiao] unsupported attachment type skipped", "terminal", up.Ident, "alarm_id", up.AlarmID, "file", f.Name, "type", f.Type)
				return
			}
			if err := uploadToBackend(client, backendURL, token, up, f); err != nil {
				if spoolErr := spoolEvidence(spoolDir, up, f); spoolErr != nil {
					// Do not send 0x9212 success if neither S3 nor durable disk accepted the file.
					panic(fmt.Errorf("backend and durable spool both failed: backend=%v spool=%v", err, spoolErr))
				}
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
	slog.Info("SentinelX SuBiao attachment receiver starting", "addr", addr, "backend", backendURL, "spool", spoolDir)
	if err := srv.ListenAndServe(); err != nil {
		slog.Error("SuBiao listener stopped", "error", err)
		os.Exit(1)
	}
}
