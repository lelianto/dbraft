package contextmcp

import (
	"context"
	"encoding/json"
	"regexp"
	"strings"

	"github.com/lelianto/dbraft/internal/contexttimeline"
)

func tools() []map[string]any {
	limit := map[string]any{"type": "integer", "minimum": 1, "maximum": 10, "default": 10}
	id := map[string]string{"type": "string", "pattern": "^[a-f0-9]{32}$"}
	return []map[string]any{
		tool("context_timeline", "List newest checkpoints in the server scope, without transcript text.", map[string]any{
			"month": map[string]string{"type": "string", "pattern": "^[0-9]{4}-(0[1-9]|1[0-2])$"}, "limit": limit,
		}),
		tool("context_search", "Find saved transcript evidence in the server scope. Returns checkpoint and event IDs.", map[string]any{
			"query": map[string]any{"type": "string", "minLength": 1, "maxLength": 256}, "limit": limit,
		}, "query"),
		tool("context_show", "Read one saved event from a checkpoint in the server scope.", map[string]any{
			"checkpoint_id": id, "event_id": id,
		}, "checkpoint_id", "event_id"),
		tool("context_handoff", "Preview a handoff from saved evidence. The current Git checkout is not inspected.", map[string]any{
			"checkpoint_id": id,
			"target":        map[string]any{"type": "string", "enum": []string{"codex", "claude-code"}},
			"mode":          map[string]any{"type": "string", "enum": []string{"continue", "review"}, "default": "continue"},
		}, "checkpoint_id", "target"),
	}
}

func tool(name, description string, properties map[string]any, required ...string) map[string]any {
	schema := map[string]any{"type": "object", "properties": properties, "additionalProperties": false}
	if len(required) > 0 {
		schema["required"] = required
	}
	return map[string]any{
		"name": name, "description": description, "inputSchema": schema,
		"annotations": map[string]bool{"readOnlyHint": true, "destructiveHint": false, "openWorldHint": false},
	}
}

type content struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

type toolResult struct {
	Content    []content `json:"content"`
	Structured any       `json:"structuredContent,omitempty"`
	IsError    bool      `json:"isError,omitempty"`
}

var opaqueID = regexp.MustCompile(`^[a-f0-9]{32}$`)
var monthID = regexp.MustCompile(`^[0-9]{4}-(0[1-9]|1[0-2])$`)

func (s *Server) call(ctx context.Context, raw json.RawMessage) (any, *rpcError) {
	invalid := &rpcError{-32602, "Invalid tool arguments"}
	var call struct {
		Name      string          `json:"name"`
		Arguments json.RawMessage `json:"arguments"`
	}
	if !decodeObject(raw, &call) {
		return nil, invalid
	}
	if len(call.Arguments) == 0 {
		call.Arguments = json.RawMessage(`{}`)
	}
	var data any
	switch call.Name {
	case "context_timeline":
		args := struct {
			Month string `json:"month"`
			Limit int    `json:"limit"`
		}{Limit: 10}
		if !decodeObject(call.Arguments, &args) || args.Limit < 1 || args.Limit > 10 || (args.Month != "" && !monthID.MatchString(args.Month)) {
			return nil, invalid
		}
		rows, err := s.store.Timeline(ctx, s.scope.Project, s.scope.Task, s.scope.Worktree, "", args.Month)
		if err != nil {
			return unavailable(), nil
		}
		out := make([]map[string]any, 0, min(args.Limit, len(rows)))
		for i := len(rows) - 1; i >= 0 && len(out) < args.Limit; i-- {
			row := rows[i]
			item := map[string]any{"checkpoint_id": row.ID, "parent": row.Parent, "task": row.Task,
				"worktree_id": row.Worktree, "source": row.Source, "captured_at": row.CapturedAt, "head": row.Head,
				"label": row.Label, "event_count": row.EventCount, "history_gap": row.Gap, "partial_tail": row.Partial}
			if row.Run != nil {
				item["run"] = map[string]any{"exit_code": row.Run.ExitCode, "workspace": row.Run.Workspace}
			}
			out = append(out, item)
		}
		data = map[string]any{"checkpoints": out, "has_more": len(rows) > len(out)}
	case "context_search":
		args := struct {
			Query string `json:"query"`
			Limit int    `json:"limit"`
		}{Limit: 10}
		if !decodeObject(call.Arguments, &args) || strings.TrimSpace(args.Query) == "" || len(args.Query) > 256 || args.Limit < 1 || args.Limit > 10 {
			return nil, invalid
		}
		rows, err := s.store.Search(ctx, s.scope.Project, s.scope.Task, s.scope.Worktree, args.Query, args.Limit)
		if err != nil {
			return unavailable(), nil
		}
		data = map[string]any{"hits": rows}
	case "context_show":
		var args struct {
			Checkpoint string `json:"checkpoint_id"`
			Event      string `json:"event_id"`
		}
		if !decodeObject(call.Arguments, &args) || !opaqueID.MatchString(args.Checkpoint) || !opaqueID.MatchString(args.Event) {
			return nil, invalid
		}
		evidence, err := s.store.Show(s.scope.Project, args.Checkpoint, args.Event)
		if err != nil || !s.allows(evidence.Checkpoint) {
			return unavailable(), nil
		}
		data = map[string]any{"checkpoint_id": evidence.ID, "source": evidence.Source, "event": evidence.Events[0]}
	case "context_handoff":
		args := struct {
			Checkpoint string `json:"checkpoint_id"`
			Target     string `json:"target"`
			Mode       string `json:"mode"`
		}{Mode: "continue"}
		if !decodeObject(call.Arguments, &args) || !opaqueID.MatchString(args.Checkpoint) ||
			(args.Target != "codex" && args.Target != "claude-code") || (args.Mode != "continue" && args.Mode != "review") {
			return nil, invalid
		}
		markdown, err := s.store.PreviewHandoff(ctx, contexttimeline.HandoffOptions{
			Project: s.scope.Project, Checkpoint: args.Checkpoint, Target: args.Target, Mode: args.Mode, Limit: 8192,
		}, s.scope.Task, s.scope.Worktree)
		if err != nil {
			return unavailable(), nil
		}
		data = map[string]any{"checkpoint_id": args.Checkpoint, "markdown": markdown}
	default:
		return nil, &rpcError{-32602, "Unknown tool"}
	}
	encoded, err := json.Marshal(data)
	if err != nil {
		return unavailable(), nil
	}
	result := toolResult{Content: []content{{"text", string(encoded)}}}
	if s.protocol == "2025-06-18" || s.protocol == currentProtocol {
		result.Structured = data
	}
	return result, nil
}

func (s *Server) allows(c contexttimeline.Checkpoint) bool {
	return (s.scope.Task == "" || s.scope.Task == c.Task) && (s.scope.Worktree == "" || s.scope.Worktree == c.Worktree)
}

func unavailable() toolResult {
	return toolResult{Content: []content{{"text", "Context evidence is unavailable in the configured scope."}}, IsError: true}
}
