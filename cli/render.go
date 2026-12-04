package main

import (
	"encoding/json"
	"fmt"
	"io"
	"math"
	"os"
	"strings"

	"golang.org/x/term"
)

const (
	ansiReset  = "\x1b[0m"
	ansiDim    = "\x1b[90m"
	ansiRed    = "\x1b[31m"
	ansiNotice = "\x1b[1;33m"
)

// outputColor enables ANSI styling only for an interactive stdout. NO_COLOR
// follows https://no-color.org: any non-empty value disables color.
func outputColor(file *os.File, getenv func(string) string) bool {
	return file != nil && getenv("NO_COLOR") == "" && term.IsTerminal(int(file.Fd()))
}

// logRenderer turns watched task logs into readable terminal output. Codex
// JSONL frames are summarized by type; anything it does not recognize is
// written as sanitized text, so no output silently disappears. All text from
// the server passes through sanitizeDisplay; only the renderer adds escapes.
type logRenderer struct {
	out       io.Writer
	color     bool
	buffer    strings.Builder
	lineStart bool
	// The item currently streaming inline; other output starts a new line.
	inline string
	// Per-item state is dropped at item.completed, keeping memory bounded.
	streamed  map[string]bool
	announced map[string]bool
}

func newLogRenderer(out io.Writer, color bool) *logRenderer {
	return &logRenderer{out: out, color: color, lineStart: true, streamed: map[string]bool{}, announced: map[string]bool{}}
}

func (r *logRenderer) render(log watchLog) error {
	r.buffer.Reset()
	for _, piece := range strings.SplitAfter(log.Message, "\n") {
		if piece != "" {
			r.piece(log.Stream, piece)
		}
	}
	_, err := io.WriteString(r.out, r.buffer.String())
	return err
}

func (r *logRenderer) piece(stream, piece string) {
	core := strings.TrimRight(piece, "\r\n")
	frame, isFrame := parseFrame(core)
	switch stream {
	case "stdout":
		if isFrame && r.stdoutFrame(frame) {
			return
		}
		if r.inline != "" {
			r.endLine()
		}
		r.write(sanitizeDisplay(piece))
	case "system":
		if isFrame && frame["type"] == "controlled.token_usage" {
			return
		}
		if isFrame && frame["type"] == "controlled.mode" && r.mode(frame) {
			return
		}
		r.prefixed(stream, core)
	default:
		r.prefixed(stream, core)
	}
}

func parseFrame(line string) (map[string]any, bool) {
	if !strings.HasPrefix(line, "{") {
		return nil, false
	}
	var frame map[string]any
	if json.Unmarshal([]byte(line), &frame) != nil {
		return nil, false
	}
	_, typed := frame["type"].(string)
	return frame, typed
}

func (r *logRenderer) stdoutFrame(frame map[string]any) bool {
	switch frame["type"] {
	case "thread.started":
		if model := text(frame, "model"); model != "" {
			r.dimLine("── 会话开始（" + model + "）──")
		}
	case "turn.started":
		r.dimLine("── 回合开始 ──")
	case "turn.completed":
		r.dimLine("── 回合结束 ──")
	case "turn.failed", "error":
		r.errorLine(frameError(frame))
	case "item.started":
		if item := object(frame, "item"); item != nil && item["type"] == "command_execution" {
			r.command(item)
		}
	case "item.updated":
	case "item.completed":
		if item := object(frame, "item"); item != nil {
			r.completed(item)
		}
	case "controlled.output.delta":
		id, delta := text(frame, "item_id"), text(frame, "text")
		if id == "" || delta == "" {
			return true
		}
		if r.inline != id {
			r.endLine()
			r.inline = id
		}
		r.streamed[id] = true
		r.write(sanitizeDisplay(delta))
	default:
		return false
	}
	return true
}

func (r *logRenderer) completed(item map[string]any) {
	id := text(item, "id")
	defer func() { delete(r.streamed, id); delete(r.announced, id) }()
	switch item["type"] {
	case "command_execution":
		if !r.announced[id] {
			r.command(item)
		}
		if output := text(item, "aggregated_output"); !r.streamed[id] && output != "" {
			r.endLine()
			r.write(sanitizeDisplay(output))
		}
		r.endLine()
		if code, ok := item["exit_code"].(float64); ok && code != 0 && code == math.Trunc(code) {
			r.styledLine(ansiRed, fmt.Sprintf("exit %d", int64(code)))
		}
	case "agent_message":
		if !r.streamed[id] {
			r.endLine()
			r.write(sanitizeDisplay(text(item, "text")))
		}
		r.endLine()
	case "reasoning":
		if reasoning := strings.TrimSpace(text(item, "text")); reasoning != "" {
			r.dimLine(reasoning)
		}
	case "file_change":
		changes, _ := item["changes"].([]any)
		for _, change := range changes {
			if value, ok := change.(map[string]any); ok && text(value, "path") != "" {
				r.dimLine("✎ " + strings.TrimSpace(text(value, "kind")+" "+text(value, "path")))
			}
		}
	case "mcp_tool_call":
		if tool := strings.Trim(text(item, "server")+"/"+text(item, "tool"), "/"); tool != "" {
			r.dimLine("⚙ " + tool)
		}
	case "web_search":
		if query := text(item, "query"); query != "" {
			r.dimLine("⌕ " + query)
		}
	}
}

func (r *logRenderer) command(item map[string]any) {
	r.announced[text(item, "id")] = true
	r.dimLine("$ " + text(item, "command"))
}

// mode reports false for an unrecognized target so the frame stays visible.
func (r *logRenderer) mode(frame map[string]any) bool {
	var notice string
	switch text(frame, "to") {
	case "REQUESTING":
		notice = "… 正在申请接管（REQUESTING）"
	case "HUMAN":
		notice = "▶ 已接管（HUMAN）"
	case "RETURNING":
		notice = "… 正在交还（RETURNING）"
	case "AUTO":
		switch text(frame, "from") {
		case "HUMAN", "RETURNING":
			notice = "◀ 已交还，恢复自动执行（AUTO）"
		case "REQUESTING":
			notice = "◀ 接管未生效，继续自动执行（AUTO）"
		default:
			notice = "◀ 自动执行（AUTO）"
		}
	case "UNKNOWN":
		notice = "? 控制状态待确认（UNKNOWN）"
	default:
		return false
	}
	r.styledLine(ansiNotice, notice)
	return true
}

func (r *logRenderer) prefixed(stream, line string) {
	if line == "" {
		return
	}
	style := ansiDim
	if stream == "stderr" {
		style = ansiRed
	}
	r.endLine()
	r.write(r.style(style, "["+stream+"]") + " " + sanitizeDisplay(line) + "\n")
}

func (r *logRenderer) errorLine(message string) {
	if message == "" {
		message = "任务报告了错误"
	}
	r.styledLine(ansiRed, "错误："+message)
}

func (r *logRenderer) dimLine(line string) { r.styledLine(ansiDim, line) }

func (r *logRenderer) styledLine(style, line string) {
	r.endLine()
	r.write(r.style(style, sanitizeDisplay(line)) + "\n")
}

func (r *logRenderer) style(style, value string) string {
	if !r.color {
		return value
	}
	return style + value + ansiReset
}

func (r *logRenderer) endLine() {
	if !r.lineStart {
		r.write("\n")
	}
	r.inline = ""
}

func (r *logRenderer) write(value string) {
	if value == "" {
		return
	}
	r.buffer.WriteString(value)
	r.lineStart = strings.HasSuffix(value, "\n")
}

func frameError(frame map[string]any) string {
	if message := text(frame, "message"); message != "" {
		return message
	}
	failure := object(frame, "error")
	if message := text(failure, "message"); message != "" {
		return message
	}
	if message := text(object(failure, "data"), "message"); message != "" {
		return message
	}
	return text(failure, "name")
}

func text(value map[string]any, key string) string {
	result, _ := value[key].(string)
	return result
}

func object(value map[string]any, key string) map[string]any {
	result, _ := value[key].(map[string]any)
	return result
}
