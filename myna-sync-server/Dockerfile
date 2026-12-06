# Multi-stage Dockerfile for GCP Cloud Run deployment
FROM golang:1.22-alpine AS builder

WORKDIR /app

COPY go.mod go.sum ./
RUN go mod download

COPY . .

RUN CGO_ENABLED=0 GOOS=linux go build -ldflags="-w -s" -o myna-sync-server .

FROM alpine:latest

RUN apk --no-cache add ca-certificates

WORKDIR /app
COPY --from=builder /app/myna-sync-server /app/myna-sync-server

ENV PORT=8080
EXPOSE 8080

ENTRYPOINT ["/app/myna-sync-server"]
