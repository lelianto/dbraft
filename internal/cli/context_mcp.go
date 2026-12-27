package cli

import (
	"context"
	"errors"
	"flag"
	"os"
	"os/signal"
	"syscall"

	"github.com/lelianto/dbraft/internal/contextmcp"
)

func runContextMCP(args []string) error {
	flags := flag.NewFlagSet("mcp", flag.ContinueOnError)
	var scope contextmcp.Scope
	flags.StringVar(&scope.Project, "project", "", "required project ID returned by context init")
	flags.StringVar(&scope.Task, "task", "", "restrict tools to one task")
	flags.StringVar(&scope.Worktree, "worktree", "", "restrict tools to one worktree ID")
	if err := flags.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	if scope.Project == "" || flags.NArg() != 0 {
		return errors.New("mcp requires -project and accepts flags only")
	}
	store, err := contextStore()
	if err != nil {
		return err
	}
	server, err := contextmcp.New(store, scope, buildVersion())
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	closeInput := context.AfterFunc(ctx, func() { _ = os.Stdin.Close() })
	defer closeInput()
	err = server.Serve(ctx, os.Stdin, os.Stdout)
	if errors.Is(err, context.Canceled) {
		return nil
	}
	return err
}
