package sessionfile

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"io"
	"os"
	"os/exec"
	"runtime/debug"
	"time"

	"golang.org/x/image/draw"
	_ "golang.org/x/image/webp"
)

const ImageCommand = "__session-file-image"

func compress(ctx context.Context, src []byte, format string) ([]byte, string, string) {
	child, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	binaryPath, err := os.Executable()
	if err != nil {
		return nil, format, "unsupported"
	}
	cmd := exec.CommandContext(child, binaryPath, ImageCommand, format)
	// No service credentials, user shell, path arguments, files or inherited
	// working directory. Input and the single sanitized output use pipes.
	cmd.Env = []string{"GOMEMLIMIT=96MiB", "GOMAXPROCS=1"}
	cmd.Dir = "/"
	cmd.Stdin = bytes.NewReader(src)
	out := new(limitedImage)
	cmd.Stdout = out
	if err = cmd.Run(); err != nil {
		if cmd.ProcessState != nil && cmd.ProcessState.ExitCode() == 3 {
			return nil, format, "too_large"
		}
		return nil, format, "unsupported"
	}
	if out.Len() == 0 {
		return nil, format, "unsupported"
	}
	if format == "webp" {
		format = "png"
	}
	if _, actual, err := image.DecodeConfig(bytes.NewReader(out.Bytes())); err != nil || actual != format {
		return nil, format, "unsupported"
	}
	return out.Bytes(), format, ""
}

type limitedImage struct{ bytes.Buffer }

func (b *limitedImage) Write(p []byte) (int, error) {
	if len(p) > maxImage-b.Len() {
		return 0, errors.New("image output too large")
	}
	return b.Buffer.Write(p)
}

func ImageWorker(format string, src io.Reader, dst io.Writer) int {
	debug.SetMemoryLimit(96 << 20)
	if !isImage(format) {
		return 2
	}
	data, err := io.ReadAll(io.LimitReader(src, maxSource+1))
	if err != nil || len(data) > maxSource {
		return 3
	}
	cfg, actual, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || actual != format {
		return 2
	}
	w, h := cfg.Width, cfg.Height
	if w <= 0 || h <= 0 || w > 16384 || h > 16384 || w*h > 16000000 {
		return 3
	}
	// Peak estimate includes decoded pixels, scratch space, one NRGBA resize,
	// input and the bounded output. Reject 16-bit bombs before decoding.
	bpp := 4
	if cfg.ColorModel == color.NRGBA64Model || cfg.ColorModel == color.RGBA64Model {
		bpp = 8
	}
	if format == "webp" {
		bpp = 8
	}
	target := 2560
	if max(w, h) >= 3*min(w, h) {
		target = 4096
	}
	tw, th := dimensions(w, h, target)
	if w*h*bpp+len(data)+tw*th*4+(20<<20) > 128<<20 {
		return 3
	}
	orientation, ok := inspectImage(data, format, w, h)
	if !ok {
		return 2
	}
	decoded, actual, err := image.Decode(bytes.NewReader(data))
	if err != nil || actual != format || decoded.Bounds().Dx() != w || decoded.Bounds().Dy() != h {
		return 2
	}
	data = nil
	var source image.Image = decoded
	if orientation > 1 {
		source = oriented{decoded, orientation, w, h}
		w, h = source.Bounds().Dx(), source.Bounds().Dy()
	}
	for attempt := 0; attempt < 3; attempt++ {
		tw, th = dimensions(w, h, target)
		current := source
		if tw != w || th != h {
			scaled := image.NewNRGBA(image.Rect(0, 0, tw, th))
			draw.ApproxBiLinear.Scale(scaled, scaled.Bounds(), source, source.Bounds(), draw.Src, nil)
			current = scaled
		}
		out := new(limitedImage)
		if format == "jpeg" {
			err = jpeg.Encode(out, current, &jpeg.Options{Quality: 85 - attempt*6})
		} else {
			// PNG and WebP are re-encoded as lossless PNG. No metadata survives.
			err = png.Encode(out, current)
		}
		if err == nil && out.Len() > 0 && out.Len() <= maxImage {
			if _, err = dst.Write(out.Bytes()); err != nil {
				return 2
			}
			return 0
		}
		target = max(tw, th) * 3 / 4
	}
	return 3
}

func dimensions(w, h, limit int) (int, int) {
	longest := max(w, h)
	if longest <= limit {
		return w, h
	}
	return max(1, w*limit/longest), max(1, h*limit/longest)
}

// Inspect the container before pixel allocation. In particular, a WebP
// extended canvas must agree with its actual VP8/VP8L frame dimensions.
func inspectImage(data []byte, format string, w, h int) (int, bool) {
	angle := 1
	switch format {
	case "png":
		for pos := 8; pos+12 <= len(data); {
			length := int(binary.BigEndian.Uint32(data[pos:]))
			if length > len(data)-pos-12 {
				return 0, false
			}
			typ := string(data[pos+4 : pos+8])
			switch typ {
			case "acTL", "fcTL", "fdAT":
				return 0, false
			case "eXIf":
				angle = orientation(data[pos+8 : pos+8+length])
			case "IEND":
				return angle, true
			}
			pos += length + 12
		}
		return 0, false
	case "webp":
		if len(data) < 12 || int(binary.LittleEndian.Uint32(data[4:]))+8 != len(data) {
			return 0, false
		}
		count := 0
		for pos := 12; pos+8 <= len(data); {
			length := int(binary.LittleEndian.Uint32(data[pos+4:]))
			if length > len(data)-pos-8 {
				return 0, false
			}
			body := data[pos+8 : pos+8+length]
			switch string(data[pos : pos+4]) {
			case "ANIM", "ANMF":
				return 0, false
			case "VP8X":
				if length != 10 || body[0]&2 != 0 {
					return 0, false
				}
			case "EXIF":
				angle = orientation(body)
			case "VP8 ":
				if length < 10 || int(binary.LittleEndian.Uint16(body[6:])&0x3fff) != w || int(binary.LittleEndian.Uint16(body[8:])&0x3fff) != h {
					return 0, false
				}
				count++
			case "VP8L":
				if length < 5 {
					return 0, false
				}
				d := binary.LittleEndian.Uint32(body[1:])
				if int(d&0x3fff)+1 != w || int((d>>14)&0x3fff)+1 != h {
					return 0, false
				}
				count++
			}
			pos += 8 + length + (length & 1)
		}
		return angle, count == 1
	case "jpeg":
		for pos := 2; pos+4 <= len(data) && data[pos] == 0xff; {
			marker := data[pos+1]
			if marker == 0xda || marker == 0xd9 {
				break
			}
			if marker == 0xff {
				pos++
				continue
			}
			length := int(binary.BigEndian.Uint16(data[pos+2:]))
			if length < 2 || length > len(data)-pos-2 {
				return 0, false
			}
			if marker == 0xe1 && bytes.HasPrefix(data[pos+4:pos+2+length], []byte("Exif\x00\x00")) {
				angle = orientation(data[pos+4 : pos+length+2])
			}
			pos += length + 2
		}
		return angle, true
	}
	return 0, false
}

func orientation(b []byte) int {
	b = bytes.TrimPrefix(b, []byte("Exif\x00\x00"))
	if len(b) < 8 {
		return 1
	}
	var order binary.ByteOrder = binary.LittleEndian
	if string(b[:2]) == "MM" {
		order = binary.BigEndian
	} else if string(b[:2]) != "II" {
		return 1
	}
	if order.Uint16(b[2:]) != 42 {
		return 1
	}
	offset := int(order.Uint32(b[4:]))
	if offset > len(b)-2 {
		return 1
	}
	n := int(order.Uint16(b[offset:]))
	for p := offset + 2; n > 0 && p+12 <= len(b); p += 12 {
		if order.Uint16(b[p:]) == 274 && order.Uint16(b[p+2:]) == 3 && order.Uint32(b[p+4:]) == 1 {
			if v := int(order.Uint16(b[p+8:])); v >= 1 && v <= 8 {
				return v
			}
		}
		n--
	}
	return 1
}

type oriented struct {
	image.Image
	angle, w, h int
}

func (i oriented) Bounds() image.Rectangle {
	if i.angle >= 5 {
		return image.Rect(0, 0, i.h, i.w)
	}
	return image.Rect(0, 0, i.w, i.h)
}
func (i oriented) At(x, y int) color.Color {
	switch i.angle {
	case 2:
		x = i.w - 1 - x
	case 3:
		x, y = i.w-1-x, i.h-1-y
	case 4:
		y = i.h - 1 - y
	case 5:
		x, y = y, x
	case 6:
		x, y = y, i.h-1-x
	case 7:
		x, y = i.w-1-y, i.h-1-x
	case 8:
		x, y = i.w-1-y, x
	}
	return i.Image.At(x, y)
}
