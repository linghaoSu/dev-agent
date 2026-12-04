package main

import (
	"bytes"
	"context"
	"os"
	"strings"
	"testing"
)

// Frames follow the shapes the controlled runtime writes
// (apps/server/src/task-control-coordinator.ts appendFrame and the token usage
// and mode rows): stdout frames end with a newline, system rows do not.
var renderFixture = []watchLog{
	{Stream: "system", Message: "Controlled Codex runtime started."},
	{Stream: "stdout", Message: `{"type":"thread.started","thread_id":"019a4e2b-7c11","model":"gpt-5.1-codex"}` + "\n"},
	{Stream: "stdout", Message: `{"type":"turn.started","turn_id":"019a4e2b-turn-1"}` + "\n"},
	{Stream: "stdout", Message: `{"type":"item.started","item":{"id":"call_cmd1","type":"command_execution","command":"/bin/bash -lc 'git status --short'","status":"inProgress"}}` + "\n"},
	{Stream: "stdout", Message: `{"type":"controlled.output.delta","kind":"command","item_id":"call_cmd1","text":" M src/app.ts\n"}` + "\n"},
	{Stream: "stdout", Message: `{"type":"controlled.output.delta","kind":"command","item_id":"call_cmd1","text":"?? notes.md\n"}` + "\n"},
	{Stream: "stdout", Message: `{"type":"item.completed","item":{"id":"call_cmd1","type":"command_execution","command":"/bin/bash -lc 'git status --short'","aggregated_output":" M src/app.ts\n?? notes.md\n","exit_code":0,"status":"completed"}}` + "\n"},
	{Stream: "stdout", Message: `{"type":"item.started","item":{"id":"call_cmd2","type":"command_execution","command":"/bin/bash -lc 'pnpm test'","status":"inProgress"}}` + "\n"},
	{Stream: "stdout", Message: `{"type":"item.completed","item":{"id":"call_cmd2","type":"command_execution","command":"/bin/bash -lc 'pnpm test'","aggregated_output":"1 failed\n","exit_code":1,"status":"failed"}}` + "\n"},
	{Stream: "system", Message: `{"type":"controlled.token_usage","mode":"AUTO","epoch":0,"inputTokens":1200,"cachedInputTokens":0,"cacheWriteInputTokens":0,"outputTokens":80,"reasoningOutputTokens":0,"totalTokens":1280}`},
	{Stream: "stdout", Message: `{"type":"controlled.output.delta","kind":"assistant","item_id":"msg_1","text":"测试失败"}` + "\n"},
	{Stream: "stdout", Message: `{"type":"controlled.output.delta","kind":"assistant","item_id":"msg_1","text":"，正在修复。"}` + "\n"},
	{Stream: "stdout", Message: `{"type":"item.completed","item":{"id":"msg_1","type":"agent_message","text":"测试失败，正在修复。"}}` + "\n"},
	{Stream: "system", Message: `{"type":"controlled.mode","from":"AUTO","to":"REQUESTING","epoch":1}`},
	{Stream: "system", Message: `{"type":"controlled.mode","from":"REQUESTING","to":"HUMAN","epoch":1}`},
	{Stream: "stdout", Message: `{"type":"item.completed","item":{"id":"msg_2","type":"agent_message","text":"好的，已按你的说明修改。"}}` + "\n"},
	{Stream: "system", Message: `{"type":"controlled.mode","from":"HUMAN","to":"RETURNING","epoch":1}`},
	{Stream: "system", Message: `{"type":"controlled.mode","from":"RETURNING","to":"AUTO","epoch":1}`},
	{Stream: "stdout", Message: `{"type":"turn.completed","turn_id":"019a4e2b-turn-1"}` + "\n"},
	{Stream: "stdout", Message: `{"type":"error","error":{"name":"turn_failed","data":{"message":"credential rejected"}}}` + "\n"},
	{Stream: "stdout", Message: "plain runner line\n"},
	{Stream: "stderr", Message: "warning: \x1b[31mred\n"},
	{Stream: "gitlab", Message: "Posted review note."},
}

const renderGolden = `[system] Controlled Codex runtime started.
── 会话开始（gpt-5.1-codex）──
── 回合开始 ──
$ /bin/bash -lc 'git status --short'
 M src/app.ts
?? notes.md
$ /bin/bash -lc 'pnpm test'
1 failed
exit 1
测试失败，正在修复。
… 正在申请接管（REQUESTING）
▶ 已接管（HUMAN）
好的，已按你的说明修改。
… 正在交还（RETURNING）
◀ 已交还，恢复自动执行（AUTO）
── 回合结束 ──
错误：credential rejected
plain runner line
[stderr] warning: \x1b[31mred
[gitlab] Posted review note.
`

func renderAll(t *testing.T, color bool, logs []watchLog) string {
	t.Helper()
	var out bytes.Buffer
	renderer := newLogRenderer(&out, color)
	for _, log := range logs {
		if err := renderer.render(log); err != nil {
			t.Fatal(err)
		}
	}
	return out.String()
}

func TestRenderGolden(t *testing.T) {
	if got := renderAll(t, false, renderFixture); got != renderGolden {
		t.Fatalf("rendered output mismatch\n--- got ---\n%s\n--- want ---\n%s", got, renderGolden)
	}
}

func TestRenderCompletedItemsWithoutDeltas(t *testing.T) {
	got := renderAll(t, false, []watchLog{
		// A watcher that joins late sees completion without the start frame.
		{Stream: "stdout", Message: `{"type":"item.completed","item":{"id":"c1","type":"command_execution","command":"ls","aggregated_output":"a.txt","exit_code":0}}` + "\n"},
		{Stream: "stdout", Message: `{"type":"turn.failed","error":{"message":"usage limit"}}` + "\n"},
		{Stream: "stdout", Message: `{"type":"error","message":"stream disconnected"}` + "\n" + `{"type":"item.updated","item":{"id":"t1","type":"todo_list"}}` + "\n"},
	})
	want := "$ ls\na.txt\n错误：usage limit\n错误：stream disconnected\n"
	if got != want {
		t.Fatalf("got %q want %q", got, want)
	}
}

func TestRenderInterleavedDeltasStartNewLines(t *testing.T) {
	got := renderAll(t, false, []watchLog{
		{Stream: "stdout", Message: `{"type":"controlled.output.delta","kind":"assistant","item_id":"m1","text":"正在检查"}` + "\n"},
		{Stream: "system", Message: `{"type":"controlled.mode","from":"AUTO","to":"UNKNOWN","epoch":1}`},
		{Stream: "stdout", Message: `{"type":"controlled.output.delta","kind":"assistant","item_id":"m1","text":"仓库"}` + "\n"},
		{Stream: "system", Message: `{"type":"controlled.mode","from":"AUTO","to":"PAUSED","epoch":1}`},
		{Stream: "stdout", Message: `{"type":"item.completed","item":{"id":"m1","type":"agent_message","text":"正在检查仓库"}}` + "\n"},
	})
	want := "正在检查\n? 控制状态待确认（UNKNOWN）\n仓库\n" +
		`[system] {"type":"controlled.mode","from":"AUTO","to":"PAUSED","epoch":1}` + "\n"
	if got != want {
		t.Fatalf("got %q want %q", got, want)
	}
}

func TestRenderColorOnlyStylesRendererText(t *testing.T) {
	got := renderAll(t, true, []watchLog{
		{Stream: "stdout", Message: `{"type":"item.started","item":{"id":"c1","type":"command_execution","command":"echo \u001b[2J"}}` + "\n"},
		{Stream: "system", Message: `{"type":"controlled.mode","from":"AUTO","to":"HUMAN","epoch":1}`},
	})
	want := ansiDim + `$ echo \x1b[2J` + ansiReset + "\n" + ansiNotice + "▶ 已接管（HUMAN）" + ansiReset + "\n"
	if got != want {
		t.Fatalf("got %q want %q", got, want)
	}
	if outputColor(nil, func(string) string { return "" }) {
		t.Fatal("a missing stdout enabled color")
	}
	file, err := os.CreateTemp(t.TempDir(), "stdout")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	if outputColor(file, func(string) string { return "" }) {
		t.Fatal("a non-terminal stdout enabled color")
	}
}

func TestWatchRawKeepsOriginalLines(t *testing.T) {
	page := pageJSON("COMPLETED", "2", false,
		watchLog{ID: "1", Sequence: "1", Stream: "stdout", Message: `{"type":"turn.started","turn_id":"t"}` + "\n"},
		watchLog{ID: "2", Sequence: "2", Stream: "system", Message: `{"type":"controlled.token_usage","totalTokens":5}`})
	for _, raw := range []bool{false, true} {
		app, out, _ := testApplication()
		if err := app.watch(context.Background(), options{taskID: "task-1", raw: raw}, watchGrant{}, page); err != nil {
			t.Fatal(err)
		}
		want := "── 回合开始 ──\n"
		if raw {
			want = `{"type":"turn.started","turn_id":"t"}` + "\n" + `{"type":"controlled.token_usage","totalTokens":5}`
		}
		if out.String() != want {
			t.Fatalf("raw=%v got %q", raw, out.String())
		}
	}
	if !strings.Contains(help, "--raw") {
		t.Fatal("help does not document --raw")
	}
}
