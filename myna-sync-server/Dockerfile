# Multi-stage Dockerfile for GCP Cloud Run and local Docker Compose deployment
FROM golang:1.22-alpine AS builder

WORKDIR /app

COPY go.mod go.sum ./
RUN go mod download

COPY . .

RUN CGO_ENABLED=0 GOOS=linux go build -ldflags="-w -s" -o myna-sync-server .

FROM alpine:latest

RUN apk --no-cache add ca-certificates && \
    addgroup -g 1000 -S myna && \
    adduser -u 1000 -S myna -G myna && \
    mkdir -p /data && \
    chown 1000:1000 /data

WORKDIR /app
COPY --from=builder /app/myna-sync-server /app/myna-sync-server

USER 1000:1000

ENV PORT=8080
ENV LOCAL_STORAGE_DIR=/data
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD ["/app/myna-sync-server", "healthcheck"]

ENTRYPOINT ["/app/myna-sync-server"]
