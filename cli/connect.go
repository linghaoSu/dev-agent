package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"sync"
)

type connectionWriter struct {
	mu *sync.Mutex
	w  io.Writer
}

func (w connectionWriter) Write(data []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.w.Write(data)
}

func (a *application) connected(ctx context.Context, opts options, grant watchGrant, initial ...watchPage) error {
	if !opts.connect {
		fmt.Fprintln(a.errOut, "Connected in read-only mode. Ctrl-C disconnects; the task continues.")
		return a.watch(ctx, opts, grant, initial...)
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	out, errOut := a.out, a.errOut
	var outputLock sync.Mutex
	a.out, a.errOut = connectionWriter{&outputLock, out}, connectionWriter{&outputLock, errOut}
	defer func() { a.out, a.errOut = out, errOut }()
	fmt.Fprintln(a.errOut, "Watching the original task. Enter text to request control; /return returns control; /detach or Ctrl-C disconnects. Empty input keeps automatic execution running.")
	open := a.input
	if open == nil {
		open = openStdinCopy
	}
	input, err := open()
	if err != nil || input == nil {
		fmt.Fprintln(a.errOut, "Command input unavailable; watching continues.")
		return a.watch(ctx, opts, grant, initial...)
	}
	defer input.Close()
	lines := make(chan controlLine)
	go readControlLines(ctx, input, lines)
	callbacks := a.controlCallbacks(opts)
	callbacks.detach = cancel
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			inputErr := runControlInput(ctx, opts.taskID, lines, callbacks)
			if inputErr == nil || ctx.Err() != nil {
				return
			}
			// Input failures do not disconnect output or silently return control.
			// A later line may reauthorize and observe its saved operation, but
			// unresolved input is never retransmitted automatically.
			fmt.Fprintln(a.errOut, "ci-agent:", inputErr)
		}
	}()
	watchErr := a.watch(ctx, opts, grant, initial...)
	cancel()
	input.Close()
	<-done
	if ctx.Err() != nil && errors.Is(watchErr, context.Canceled) {
		return nil
	}
	return watchErr
}
