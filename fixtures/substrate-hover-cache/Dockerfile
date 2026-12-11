FROM golang:1.27.1-bookworm
COPY probe.go /tmp/probe.go
RUN CGO_ENABLED=0 go build -trimpath -o /usr/local/bin/cache-proof /tmp/probe.go && rm /tmp/probe.go
