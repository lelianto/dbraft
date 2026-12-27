package contexttimeline

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode"
)

const localRunSource = "local-run"
const maxUntrackedBytes = 128 << 20
const maxRunCommand = 512

type RunOptions struct {
	Project, Task, Parent, CWD string
	Args                       []string
	Stdin                      io.Reader
	Output                     io.Writer
}

type LocalRun struct {
	Command     string `json:"command"`
	Directory   string `json:"directory"`
	ExitCode    int    `json:"exit_code"`
	Fingerprint string `json:"fingerprint"`
	Workspace   string `json:"workspace"`
}

func validRunCheckpoint(c Checkpoint) bool {
	if c.Source != localRunSource {
		return validAgent(c.Source) && c.Run == nil
	}
	r := c.Run
	return c.EventCount == 0 && r != nil && r.Command != "" && len(r.Command) <= maxRunCommand &&
		r.Directory != "" && len(r.Directory) <= 400 &&
		r.ExitCode >= 0 && len(r.Fingerprint) == 64 && gitObject.MatchString(r.Fingerprint) &&
		(r.Workspace == "stable" || r.Workspace == "changed" || r.Workspace == "unknown")
}

func (s Store) RunLocal(ctx context.Context, opt RunOptions) (Checkpoint, error) {
	if !taskName.MatchString(opt.Task) || len(opt.Args) == 0 || opt.Args[0] == "" {
		return Checkpoint{}, errors.New("expected a task and a command after --")
	}
	root, err := gitText(ctx, opt.CWD, "rev-parse", "--show-toplevel")
	if err != nil {
		return Checkpoint{}, err
	}
	root, err = filepath.EvalSymlinks(root)
	if err != nil {
		return Checkpoint{}, err
	}
	cwd, err := filepath.EvalSymlinks(opt.CWD)
	if err != nil {
		return Checkpoint{}, err
	}
	workingDir, err := filepath.Rel(root, cwd)
	if err != nil || !filepath.IsLocal(workingDir) {
		return Checkpoint{}, errors.New("command directory must be inside the worktree")
	}
	directoryDisplay := sanitize(filepath.ToSlash(workingDir), 400)
	if directoryDisplay == "" {
		directoryDisplay = "[directory omitted]"
	}
	dir, err := s.project(opt.Project)
	if err != nil {
		return Checkpoint{}, err
	}
	if err := checkPrivateDir(dir); err != nil {
		return Checkpoint{}, err
	}
	rel, err := filepath.Rel(root, dir)
	if err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return Checkpoint{}, errors.New("context state must be outside the checkout")
	}
	worktree := digest([]byte(opt.Project + "\x00" + root))[:32]
	parentOptions := CaptureOptions{Project: opt.Project, Task: opt.Task, Parent: opt.Parent, Agent: localRunSource}
	findParent := func() (string, error) {
		records, err := batches(ctx, dir, opt.Project)
		if err != nil {
			return "", err
		}
		return selectParent(dir, parentOptions, worktree, records)
	}
	if _, err := findParent(); err != nil {
		return Checkpoint{}, err
	}
	gitBefore, before, err := runFingerprint(ctx, root)
	if err != nil {
		return Checkpoint{}, err
	}
	display := commandDisplay(opt.Args)
	if display == "" {
		return Checkpoint{}, errors.New("command has no printable display")
	}
	cmd := exec.CommandContext(ctx, opt.Args[0], opt.Args[1:]...)
	cmd.Dir, cmd.Stdin, cmd.Stdout, cmd.Stderr = cwd, opt.Stdin, opt.Output, opt.Output
	cmd.WaitDelay = 2 * time.Second
	if err := cmd.Start(); err != nil {
		return Checkpoint{}, fmt.Errorf("start local command: %w", err)
	}
	waitErr := cmd.Wait()
	if err := ctx.Err(); err != nil {
		return Checkpoint{}, err
	}
	exitCode := cmd.ProcessState.ExitCode()
	var exitErr *exec.ExitError
	if waitErr != nil && (exitCode < 0 || !errors.As(waitErr, &exitErr)) {
		return Checkpoint{}, fmt.Errorf("local command did not complete normally: %w", waitErr)
	}
	workspace := "stable"
	if _, after, err := runFingerprint(ctx, root); err != nil {
		workspace = "unknown"
	} else if before != after {
		workspace = "changed"
	}
	gitBefore.Unstable = workspace != "stable"
	unlock, err := lock(dir, "capture")
	if err != nil {
		return Checkpoint{}, err
	}
	defer unlock()
	parent, err := findParent()
	if err != nil {
		return Checkpoint{}, err
	}
	id, err := randomID()
	if err != nil {
		return Checkpoint{}, err
	}
	checkpoint := Checkpoint{
		Schema: schema, ID: id, Project: opt.Project, Worktree: worktree, Task: opt.Task, Source: localRunSource,
		Parent: parent, CapturedAt: time.Now().UTC(), GitState: gitBefore, Label: "Local command",
		Run: &LocalRun{Command: display, Directory: directoryDisplay, ExitCode: exitCode,
			Fingerprint: before, Workspace: workspace},
	}
	return checkpoint, publishBatch(ctx, dir, batch{Checkpoint: checkpoint, Local: true})
}

func commandDisplay(args []string) string {
	display := make([]string, len(args))
	redactNext := false
	for i, arg := range args {
		if redactNext {
			display[i] = "[redacted]"
			redactNext = false
			continue
		}
		switch strings.ToLower(strings.ReplaceAll(arg, "_", "-")) {
		case "--password", "--token", "--api-key", "--access-token", "--refresh-token", "--client-secret":
			redactNext = i > 0
		}
		if arg == "" || strings.ContainsAny(arg, `"'\`) || strings.ContainsFunc(arg, unicode.IsSpace) {
			arg = strconv.Quote(arg)
		}
		display[i] = arg
	}
	return sanitize(strings.Join(display, " "), maxRunCommand)
}

// Git status records the names of untracked files. Include their contents so
// editing an existing draft also changes the run fingerprint.
func runFingerprint(ctx context.Context, root string) (GitState, string, error) {
	state, err := gitState(ctx, root)
	if err != nil {
		return state, "", err
	}
	var paths bytes.Buffer
	if err := git(ctx, root, &paths, "ls-files", "-z", "--others", "--exclude-standard"); err != nil {
		return state, "", err
	}
	hash := sha256.New()
	_, _ = io.WriteString(hash, state.Fingerprint)
	remaining := int64(maxUntrackedBytes)
	for _, path := range strings.Split(paths.String(), "\x00") {
		if path == "" {
			continue
		}
		if err := ctx.Err(); err != nil {
			return state, "", err
		}
		entry, err := untrackedDigest(filepath.Join(root, filepath.FromSlash(path)), &remaining)
		if err != nil {
			return state, "", fmt.Errorf("fingerprint untracked files: %w", err)
		}
		_, _ = fmt.Fprintf(hash, "\x00%s\x00%s", path, entry)
	}
	return state, hex.EncodeToString(hash.Sum(nil)), nil
}

func untrackedDigest(path string, remaining *int64) (string, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return "", err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		target, err := os.Readlink(path)
		return "symlink:" + digest([]byte(target)), err
	}
	if !info.Mode().IsRegular() || info.Size() > *remaining {
		return "", errors.New("expected regular files within the 128 MiB untracked input limit")
	}
	file, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer file.Close()
	opened, err := file.Stat()
	if err != nil || !os.SameFile(info, opened) {
		return "", errors.New("untracked file was replaced before reading")
	}
	hash := sha256.New()
	n, err := io.Copy(hash, io.LimitReader(file, info.Size()+1))
	after, statErr := file.Stat()
	if err != nil || statErr != nil || n != info.Size() || !after.ModTime().Equal(info.ModTime()) {
		return "", errors.New("untracked file changed while reading")
	}
	*remaining -= n
	return fmt.Sprintf("%o:%x", info.Mode().Perm(), hash.Sum(nil)), nil
}
