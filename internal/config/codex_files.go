package config

// CodexFileUploads is a startup snapshot. Only an explicit on grants access.
// Invalid values must never be logged, including when they came from a shell.
func CodexFileUploads() (documents, images bool, invalid []string) {
	enabled := func(key string) bool {
		switch DaemonSwitch(key) {
		case "on":
			return true
		case "", "off":
		default:
			invalid = append(invalid, key)
		}
		return false
	}
	documents = enabled("POCKETCTL_CODEX_FILE_UPLOAD")
	images = enabled("POCKETCTL_CODEX_IMAGE_UPLOAD") && documents
	return
}
