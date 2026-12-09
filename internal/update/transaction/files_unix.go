//go:build darwin || linux

package transaction

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"syscall"

	"github.com/google/uuid"
	"github.com/pocketctl/pocketctl/internal/update"
	"golang.org/x/sys/unix"
)

var tagPattern = regexp.MustCompile(`^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$`)

func validID(id string) bool {
	v, err := uuid.Parse(id)
	return err == nil && v != uuid.Nil && v.String() == id
}
func validTag(tag string) bool { return len(tag) <= 64 && tagPattern.MatchString(tag) }
func validHash(h string) bool {
	b, err := hex.DecodeString(h)
	return err == nil && len(b) == sha256.Size && hex.EncodeToString(b) == h
}
func digest(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	_, err = io.Copy(h, f)
	return hex.EncodeToString(h.Sum(nil)), err
}
func syncDir(path string) error {
	d, err := os.Open(path)
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}

// Stage in the destination directory, persist bytes and metadata, atomically
// replace the name and persist the rename before recording the next state.
func publish(path string, mode os.FileMode, owner *syscall.Stat_t, write func(*os.File) error) error {
	dir := filepath.Dir(path)
	f, err := os.CreateTemp(dir, ".stage-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	defer f.Close()
	if err = write(f); err != nil {
		return err
	}
	if owner != nil {
		uid := -1
		if os.Geteuid() == 0 {
			uid = int(owner.Uid)
		} else if int(owner.Uid) != os.Geteuid() {
			return errors.New("unexpected install owner")
		}
		if err = f.Chown(uid, int(owner.Gid)); err != nil {
			return err
		}
	}
	if err = f.Chmod(mode); err != nil {
		return err
	}
	// Creation can inherit an ACL or security label from this directory,
	// even when the existing installed executable has no such metadata.
	// Refuse an incompatible staged executable before publishing its name.
	if mode.Perm()&0111 != 0 {
		if err := imageAttributes(f.Name()); err != nil {
			return err
		}
	}
	if err = f.Sync(); err != nil {
		return err
	}
	if err = f.Close(); err != nil {
		return err
	}
	if err = os.Rename(f.Name(), path); err != nil {
		return err
	}
	return syncDir(dir)
}
func copyImage(source, dest, sha string, mode os.FileMode, owner *syscall.Stat_t) error {
	in, err := os.Open(source)
	if err != nil {
		return err
	}
	defer in.Close()
	return copyReader(in, dest, sha, mode, owner)
}

var errImageDigestChanged = errors.New("image digest changed")

func copyReader(in io.Reader, dest, sha string, mode os.FileMode, owner *syscall.Stat_t) error {
	if !validHash(sha) {
		return errors.New("invalid image digest")
	}
	return publish(dest, mode, owner, func(out *os.File) error {
		h := sha256.New()
		if _, err := io.Copy(io.MultiWriter(out, h), in); err != nil {
			return err
		}
		if hex.EncodeToString(h.Sum(nil)) != sha {
			return errImageDigestChanged
		}
		return nil
	})
}
func save(path string, value any, mode os.FileMode) error {
	return publish(path, mode, nil, func(f *os.File) error { return json.NewEncoder(f).Encode(value) })
}
func load(path string, v any) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	return json.NewDecoder(io.LimitReader(f, 1<<20)).Decode(v)
}
func lock(dir, name string) (*os.File, error) {
	f, err := os.OpenFile(filepath.Join(dir, name), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if err = unix.Flock(int(f.Fd()), unix.LOCK_EX); err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}
func secureDir(path string, perm os.FileMode, uid int) error {
	err := os.Mkdir(path, perm)
	created := err == nil
	if created {
		// Explicitly grant traversal of the protected one-byte mailbox even
		// when sudo runs with a 077 umask.
		if err = os.Chmod(path, perm); err != nil {
			return err
		}
	} else if !os.IsExist(err) {
		return err
	}
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !info.IsDir() || info.Mode().Perm()&0022 != 0 || int(info.Sys().(*syscall.Stat_t).Uid) != uid {
		return fmt.Errorf("unsafe directory: %s", path)
	}
	if created {
		return syncDir(filepath.Dir(path))
	}
	return nil
}
func safeMode(info os.FileInfo) bool {
	return info.Mode().IsRegular() && info.Mode()&(os.ModeSetuid|os.ModeSetgid) == 0 && info.Mode().Perm()&0022 == 0 && info.Mode().Perm()&0111 != 0 && info.Sys().(*syscall.Stat_t).Nlink == 1
}

func trustedRootPath(path string) error {
	if err := update.ValidateElevatedExecutable(path); err != nil {
		return err
	}
	real, err := filepath.EvalSymlinks(path)
	if err != nil {
		return err
	}
	for {
		if err := checkRootACL(real); err != nil {
			return err
		}
		next := filepath.Dir(real)
		if next == real {
			return nil
		}
		real = next
	}
}

func secureRootDir(path string, mode os.FileMode) error {
	if err := secureDir(path, mode, 0); err != nil {
		return err
	}
	return trustedRootPath(path)
}
