package codexapp

import (
	"context"
	"errors"
	"testing"
)

func TestReviewFenceUnderWriteLock(t *testing.T) {
	c := &Client{write: make(chan struct{}, 1), done: make(chan struct{})}
	called := false
	ctx := WithWriteFence(context.Background(), func() bool {
		called = true
		if len(c.write) != 1 {
			t.Fatal("not serialized")
		}
		return false
	})
	if !errors.Is(c.writeMessage(ctx, nil), ErrRequestNotWritten) || !called || len(c.write) != 0 {
		t.Fatal("write did not fail closed")
	}
}
