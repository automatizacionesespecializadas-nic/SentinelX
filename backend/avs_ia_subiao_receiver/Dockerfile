FROM golang:1.27-alpine AS build
WORKDIR /src
COPY go.mod ./
RUN go mod download
COPY main.go ./
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/subiao-receiver .

FROM alpine:3.22
RUN apk add --no-cache ca-certificates
COPY --from=build /out/subiao-receiver /usr/local/bin/subiao-receiver
ENV SUBIAO_LISTEN_ADDR=:6016
EXPOSE 6016
ENTRYPOINT ["/usr/local/bin/subiao-receiver"]
