package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/pocketctl/pocketctl/internal/config"
	"github.com/pocketctl/pocketctl/internal/session"
	"github.com/pocketctl/pocketctl/internal/sessionfile"
	"golang.org/x/term"
)

const filesUsage = "pocketctl files attach --session ID [--turn NATIVE_TURN] [--worktree DIR] [--snapshot-for PAGE.html] FILE\n" +
	"pocketctl files allow-worktree --session ID --worktree DIR\n" +
	"pocketctl files revoke-worktree --session ID\n" +
	"Paths are relative to the current directory. Attach requires confirmation on the host.\n" +
	"路径相对当前目录。补传单个文件或授权额外工作树需要在主机终端确认。"

func runFiles(args []string) error {
	if len(args) == 0 || args[0] == "help" || args[0] == "--help" || args[0] == "-h" {
		fmt.Println(filesUsage)
		return nil
	}
	q := sessionfile.LocalRequest{Action: args[0]}
	flags := flag.NewFlagSet("files", flag.ContinueOnError)
	flags.Usage = func() { fmt.Fprintln(os.Stderr, filesUsage) }
	flags.StringVar(&q.Session, "session", "", "Codex session ID")
	flags.StringVar(&q.Turn, "turn", "", "native turn ID")
	flags.StringVar(&q.Worktree, "worktree", "", "registered additional worktree")
	flags.StringVar(&q.SnapshotFor, "snapshot-for", "", "HTML file represented by the screenshot")
	if err := flags.Parse(args[1:]); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	if q.Session == "" {
		return errors.New(filesUsage)
	}
	switch q.Action {
	case "attach":
		if flags.NArg() != 1 {
			return errors.New(filesUsage)
		}
		q.Path = flags.Arg(0)
	case "allow-worktree", "revoke-worktree":
		if flags.NArg() != 0 || q.Turn != "" || q.SnapshotFor != "" || (q.Action == "allow-worktree") != (q.Worktree != "") {
			return errors.New(filesUsage)
		}
	default:
		return errors.New(filesUsage)
	}
	if q.Action != "revoke-worktree" && (!term.IsTerminal(int(os.Stdin.Fd())) || !term.IsTerminal(int(os.Stdout.Fd()))) {
		return errors.New("local interactive terminal required / 请在主机终端确认")
	}
	for _, p := range []*string{&q.Path, &q.SnapshotFor, &q.Worktree} {
		if *p != "" {
			abs, err := filepath.Abs(*p)
			if err != nil {
				return err
			}
			*p = abs
		}
	}
	if q.Action == "attach" && q.Turn == "" {
		target := q.Path
		if q.SnapshotFor != "" {
			target = q.SnapshotFor
		}
		turn, err := session.LinkedCodexTurn(q.Session, target)
		if err != nil {
			return err
		}
		q.Turn = turn
	}
	dir, err := config.ConfigDir()
	if err != nil {
		return err
	}
	conn, err := net.DialTimeout("unix", sessionfile.LocalSocket(dir), 3*time.Second)
	if err != nil {
		return errors.New("local file service unavailable / 请检查 daemon 版本和文件上传开关")
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(105 * time.Second))
	in := json.NewDecoder(io.LimitReader(conn, 64<<10))
	out := json.NewEncoder(conn)
	if err := out.Encode(q); err != nil {
		return err
	}
	var reply sessionfile.LocalReply
	if err := in.Decode(&reply); err != nil {
		return err
	}
	if reply.Confirmation != "" {
		fmt.Println(reply.Confirmation)
		fmt.Print("Type CONFIRM to continue / 输入 CONFIRM 确认，其他输入取消 > ")
		line, err := bufio.NewReader(os.Stdin).ReadString('\n')
		if err != nil || strings.TrimSpace(line) != "CONFIRM" {
			return errors.New("cancelled / 已取消")
		}
		if err := out.Encode("CONFIRM"); err != nil {
			return err
		}
		reply = sessionfile.LocalReply{}
		if err := in.Decode(&reply); err != nil {
			return err
		}
	}
	if !reply.Accepted {
		return fmt.Errorf("files: %s", reply.Error)
	}
	if q.Action == "attach" {
		fmt.Println("Queued for verification and upload / 已排队，最终状态请查看会话")
	}
	if q.Action == "allow-worktree" {
		fmt.Println("Worktree authorized until disconnect or revoke / 当前连接已授权，可随时撤销")
	}
	if q.Action == "revoke-worktree" {
		fmt.Println("Worktree revoked / 已撤销后续采集授权")
	}
	return nil
}
