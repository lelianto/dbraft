package cli

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"syscall"
	"time"

	"github.com/lelianto/dbraft/internal/config"
	"github.com/lelianto/dbraft/internal/contexttimeline"
)

func runContext(args []string) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" {
		fmt.Fprintln(os.Stdout, "Usage: dbraft context <init|projects|checkpoint|run|timeline|search|show|preview|handoff|backup|pull> [flags]")
		return nil
	}
	store, err := contextStore()
	if err != nil {
		return err
	}
	cwd, err := os.Getwd()
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	flags := flag.NewFlagSet("context "+args[0], flag.ContinueOnError)
	project := flags.String("project", "", "project ID returned by context init")
	timeout := flags.Duration("timeout", 5*time.Minute, "operation deadline")
	var quiet bool
	var run func(context.Context) (any, error)
	positional := args[1:]
	switch args[0] {
	case "init":
		run = func(context.Context) (any, error) {
			id, err := store.Init()
			return map[string]string{"project_id": id}, err
		}
	case "projects":
		run = func(ctx context.Context) (any, error) {
			ids, err := store.Projects(ctx)
			return map[string]any{"projects": ids}, err
		}
	case "checkpoint":
		options := contexttimeline.CaptureOptions{CWD: cwd}
		flags.StringVar(&options.Task, "task", "", "task identifier")
		flags.StringVar(&options.Agent, "source", "", "claude-code or codex")
		flags.StringVar(&options.Session, "session", "", "path to the selected JSONL transcript")
		flags.StringVar(&options.Label, "label", "", "checkpoint label")
		flags.StringVar(&options.Goal, "goal", "", "task goal")
		flags.StringVar(&options.Next, "next", "", "next known action")
		flags.StringVar(&options.Parent, "parent", "", "prior checkpoint for this task")
		flags.StringVar(&options.FromHandoff, "from-handoff", "", "handoff ID from the previous agent")
		flags.BoolVar(&quiet, "precompact", false, "read a Claude Code PreCompact hook from stdin and emit no output")
		run = func(ctx context.Context) (any, error) {
			options.Project = *project
			if quiet {
				if options.Agent != "" || options.Session != "" {
					return nil, errors.New("-precompact reads source and session from the hook")
				}
				if err := readPreCompact(os.Stdin, &options); err != nil {
					return nil, err
				}
				short, cancel := context.WithTimeout(ctx, 10*time.Second)
				defer cancel()
				return store.Capture(short, options)
			}
			return store.Capture(ctx, options)
		}
	case "run":
		options := contexttimeline.RunOptions{CWD: cwd, Stdin: os.Stdin, Output: os.Stderr}
		task := flags.String("task", "", "task identifier")
		parent := flags.String("parent", "", "prior checkpoint for this task")
		flags.Usage = func() {
			fmt.Fprintln(flags.Output(), "Usage: dbraft context run -project ID -task TASK [flags] -- COMMAND [args...]")
			flags.PrintDefaults()
		}
		if separator := slices.Index(positional, "--"); separator >= 0 {
			options.Args = positional[separator+1:]
			positional = positional[:separator]
		}
		run = func(ctx context.Context) (any, error) {
			options.Project, options.Task, options.Parent = *project, *task, *parent
			return store.RunLocal(ctx, options)
		}
	case "timeline":
		task := flags.String("task", "", "filter by task")
		worktree := flags.String("worktree", "", "filter by worktree ID")
		source := flags.String("source", "", "filter by agent")
		month := flags.String("month", "", "filter by UTC month (YYYY-MM)")
		limit := flags.Int("limit", 0, "number of newest checkpoints per page (0 returns all)")
		offset := flags.Int("offset", 0, "number of newest checkpoints to skip when paginating")
		flags.Bool("json", true, "emit JSON")
		run = func(ctx context.Context) (any, error) {
			if *limit != 0 {
				return store.PageTimeline(ctx, *project, *task, *worktree, *source, *month, *limit, *offset)
			}
			if *offset != 0 {
				return nil, errors.New("invalid checkpoint page")
			}
			records, err := store.Timeline(ctx, *project, *task, *worktree, *source, *month)
			return map[string]any{"checkpoints": records}, err
		}
	case "show":
		checkpoint := flags.String("checkpoint", "", "checkpoint ID")
		event := flags.String("event", "", "optional event ID from a handoff reference")
		run = func(context.Context) (any, error) { return store.Show(*project, *checkpoint, *event) }
	case "search":
		task := flags.String("task", "", "filter by task")
		worktree := flags.String("worktree", "", "filter by worktree ID")
		query := flags.String("query", "", "case-insensitive search text")
		limit := flags.Int("limit", 10, "maximum results")
		run = func(ctx context.Context) (any, error) {
			hits, err := store.Search(ctx, *project, *task, *worktree, *query, *limit)
			return map[string]any{"hits": hits}, err
		}
	case "handoff":
		options := contexttimeline.HandoffOptions{CWD: cwd}
		flags.StringVar(&options.Checkpoint, "checkpoint", "", "checkpoint ID")
		flags.StringVar(&options.Target, "target", "", "claude-code or codex")
		flags.StringVar(&options.Mode, "mode", "continue", "continue or review")
		flags.StringVar(&options.Out, "out", "", "new output file in a private directory")
		flags.IntVar(&options.Limit, "max-bytes", 8192, "maximum UTF-8 handoff size")
		run = func(ctx context.Context) (any, error) {
			options.Project = *project
			return store.Handoff(ctx, options)
		}
	case "preview":
		options := contexttimeline.HandoffOptions{Limit: 8192}
		flags.StringVar(&options.Checkpoint, "checkpoint", "", "checkpoint ID")
		flags.StringVar(&options.Target, "target", "", "claude-code or codex")
		flags.StringVar(&options.Mode, "mode", "continue", "continue or review")
		run = func(ctx context.Context) (any, error) {
			options.Project = *project
			markdown, err := store.PreviewHandoff(ctx, options, "", "")
			return map[string]string{"markdown": markdown}, err
		}
	case "backup":
		run = func(ctx context.Context) (any, error) {
			return store.Backup(ctx, *project, contexttimeline.RemoteOptions{Destination: config.Env("REMOTE"), Recipient: config.Env("AGE_RECIPIENT")})
		}
	case "pull":
		month := flags.String("month", "", "checkpoint month in UTC (YYYY-MM)")
		identity := flags.String("identity", "", "age identity file")
		run = func(ctx context.Context) (any, error) {
			return store.Pull(ctx, *project, *month, contexttimeline.RemoteOptions{Destination: config.Env("REMOTE"), Identity: *identity})
		}
	default:
		return errors.New("unknown context subcommand")
	}
	if err := flags.Parse(positional); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	if flags.NArg() != 0 || *timeout <= 0 {
		return errors.New("context accepts flags and a positive timeout")
	}
	ctx, cancel := context.WithTimeout(ctx, *timeout)
	defer cancel()
	result, err := run(ctx)
	if err != nil {
		if args[0] == "pull" {
			_ = json.NewEncoder(os.Stdout).Encode(result)
		}
		return err
	}
	if quiet {
		return nil
	}
	if err := json.NewEncoder(os.Stdout).Encode(result); err != nil {
		return err
	}
	if args[0] == "run" {
		if code := result.(contexttimeline.Checkpoint).Run.ExitCode; code != 0 {
			return contextRunExit(code)
		}
	}
	return nil
}

type contextRunExit int

func (e contextRunExit) Error() string { return fmt.Sprintf("local command exited with status %d", e) }

func contextStore() (contexttimeline.Store, error) {
	root := config.Env("CONTEXT_DIR")
	if root == "" {
		configDir, err := os.UserConfigDir()
		if err != nil {
			return contexttimeline.Store{}, err
		}
		root = filepath.Join(configDir, "dbraft-context")
	}
	return contexttimeline.Store{Root: root}, nil
}

func readPreCompact(input io.Reader, options *contexttimeline.CaptureOptions) error {
	var payload struct {
		Event   string `json:"hook_event_name"`
		Session string `json:"session_id"`
		Path    string `json:"transcript_path"`
		CWD     string `json:"cwd"`
	}
	decoder := json.NewDecoder(io.LimitReader(input, 64<<10))
	if decoder.Decode(&payload) != nil || decoder.Decode(new(any)) != io.EOF || payload.Event != "PreCompact" ||
		payload.Session == "" || !filepath.IsAbs(payload.Path) || !filepath.IsAbs(payload.CWD) {
		return errors.New("invalid Claude Code PreCompact input")
	}
	options.Agent, options.Session, options.CWD, options.ExpectedSession = "claude-code", payload.Path, payload.CWD, payload.Session
	if options.Label == "" {
		options.Label = "before-compaction"
	}
	return nil
}
