package api

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// ---- PKCE Utilities ----

// GenerateCodeVerifier creates a cryptographically random code verifier
// per RFC 7636. Returns 32 random bytes encoded as base64url (43 chars).
func GenerateCodeVerifier() (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", fmt.Errorf("generate code verifier: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// ComputeCodeChallenge computes the S256 code challenge from a code verifier.
// Returns the SHA256 hash of the verifier, base64url-encoded.
func ComputeCodeChallenge(verifier string) string {
	h := sha256.Sum256([]byte(verifier))
	return base64.RawURLEncoding.EncodeToString(h[:])
}

// ---- OAuth 2.0 Device Authorization Grant ----

// DeviceAuthResponse is the response from POST /api/auth/device/authorize.
type DeviceAuthResponse struct {
	DeviceCode              string `json:"device_code"`
	UserCode                string `json:"user_code"`
	VerificationURI         string `json:"verification_uri"`
	VerificationURIComplete string `json:"verification_uri_complete"`
	ExpiresIn               int    `json:"expires_in"`
	Interval                int    `json:"interval"`
}

// DeviceTokenResponse is the response from POST /api/auth/device/token.
type DeviceTokenResponse struct {
	AccessToken      string `json:"access_token"`
	RefreshToken     string `json:"refresh_token"`
	TokenType        string `json:"token_type"`
	ExpiresIn        int    `json:"expires_in"`
	Error            string `json:"error"`
	ErrorDescription string `json:"error_description"`
}

// DeviceAuthorize sends a device authorization request per RFC 8628 §3.1.
func DeviceAuthorize(baseURL, clientID, codeChallenge, machineID string) (*DeviceAuthResponse, error) {
	body := map[string]string{
		"client_id":             clientID,
		"code_challenge":        codeChallenge,
		"code_challenge_method": "S256",
	}
	if machineID != "" {
		body["machine_id"] = machineID
	}

	resp, err := postJSON(baseURL+"/api/auth/device/authorize", body)
	if err != nil {
		return nil, err
	}
	if errMsg, ok := resp["error"].(string); ok {
		desc, _ := resp["error_description"].(string)
		return nil, fmt.Errorf("%s: %s", errMsg, desc)
	}
	return &DeviceAuthResponse{
		DeviceCode:              stringField(resp, "device_code"),
		UserCode:                stringField(resp, "user_code"),
		VerificationURI:         stringField(resp, "verification_uri"),
		VerificationURIComplete: stringField(resp, "verification_uri_complete"),
		ExpiresIn:               intField(resp, "expires_in"),
		Interval:                intField(resp, "interval"),
	}, nil
}

// DeviceToken polls the token endpoint for an access token per RFC 8628 §3.4.
func DeviceToken(baseURL, deviceCode, clientID, codeVerifier string) (*DeviceTokenResponse, error) {
	return DeviceTokenContext(context.Background(), baseURL, deviceCode, clientID, codeVerifier)
}

// DeviceTokenContext polls for a token with cancellation and deadline support.
func DeviceTokenContext(ctx context.Context, baseURL, deviceCode, clientID, codeVerifier string) (*DeviceTokenResponse, error) {
	body := map[string]string{
		"grant_type":    "urn:ietf:params:oauth:grant-type:device_code",
		"device_code":   deviceCode,
		"client_id":     clientID,
		"code_verifier": codeVerifier,
	}

	resp, err := postJSONContext(ctx, baseURL+"/api/auth/device/token", body)
	if err != nil {
		return nil, err
	}

	result := &DeviceTokenResponse{
		AccessToken:      stringField(resp, "access_token"),
		RefreshToken:     stringField(resp, "refresh_token"),
		TokenType:        stringField(resp, "token_type"),
		ExpiresIn:        intField(resp, "expires_in"),
		Error:            stringField(resp, "error"),
		ErrorDescription: stringField(resp, "error_description"),
	}
	return result, nil
}

// ---- Token Revocation ----

// RevokeToken revokes an access or refresh token per RFC 7009 semantics.
func RevokeToken(baseURL, token, tokenTypeHint string) error {
	body := map[string]string{"token": token}
	if tokenTypeHint != "" {
		body["token_type_hint"] = tokenTypeHint
	}
	_, err := postJSON(baseURL+"/api/auth/revoke", body)
	return err
}

// ---- Email Verification Code Auth ----

// SendEmailCode requests a verification code for the given email address.
func SendEmailCode(baseURL, email, lang string) error {
	resp, err := postJSON(baseURL+"/api/auth/email/send", map[string]string{"email": email, "lang": lang})
	if err != nil {
		return err
	}
	if resp["success"] == true {
		return nil
	}
	if msg, ok := resp["error"].(string); ok {
		return fmt.Errorf("%s", msg)
	}
	return fmt.Errorf("unexpected response")
}

// VerifyEmailCode verifies the email code and returns access/refresh tokens.
// machineID binds the issued token pair to this local Pocketctl installation.
func VerifyEmailCode(baseURL, email, code, lang, machineID string) (accessToken, refreshToken string, err error) {
	body := map[string]string{"email": email, "code": code, "lang": lang}
	if machineID != "" {
		body["machine_id"] = machineID
	}
	resp, err := postJSON(baseURL+"/api/auth/email/verify", body)
	if err != nil {
		return "", "", err
	}
	at, _ := resp["access_token"].(string)
	rt, _ := resp["refresh_token"].(string)
	if at == "" {
		if msg, ok := resp["error"].(string); ok {
			return "", "", fmt.Errorf("%s", msg)
		}
		return "", "", fmt.Errorf("verification failed")
	}
	return at, rt, nil
}

// ---- Token Management ----

// ErrRefreshRejected means the refresh endpoint explicitly rejected credentials.
// Transport, rate-limit, malformed-response and server errors do not imply expiry.
var ErrRefreshRejected = errors.New("refresh credentials rejected")

type httpResponseError struct {
	status  int
	message string
}

func (e *httpResponseError) Error() string { return e.message }

// RefreshToken refreshes an access token using a refresh token. machineID is
// used only to backfill legacy refresh tokens that predate machine binding.
func RefreshToken(baseURL, refreshToken, machineID string) (accessToken, newRefreshToken string, err error) {
	return RefreshTokenContext(context.Background(), baseURL, refreshToken, machineID)
}

// RefreshTokenContext bounds refresh work even if the server stops responding.
func RefreshTokenContext(ctx context.Context, baseURL, refreshToken, machineID string) (accessToken, newRefreshToken string, err error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	body := map[string]string{"refresh_token": refreshToken}
	if machineID != "" {
		body["machine_id"] = machineID
	}
	resp, err := postJSONContext(ctx, baseURL+"/api/auth/refresh", body)
	if err != nil {
		var responseErr *httpResponseError
		if errors.As(err, &responseErr) && responseErr.status == http.StatusUnauthorized {
			return "", "", ErrRefreshRejected
		}
		return "", "", err
	}
	at, _ := resp["access_token"].(string)
	rt, _ := resp["refresh_token"].(string)
	if at == "" || rt == "" {
		if msg, ok := resp["error"].(string); ok {
			return "", "", fmt.Errorf("%s", msg)
		}
		return "", "", fmt.Errorf("refresh failed")
	}
	return at, rt, nil
}

// ---- Health Check ----

// HealthCheck sends a GET request to the relay's /health endpoint.
func HealthCheck(baseURL string) (string, error) {
	resp, err := http.Get(baseURL + "/health")
	if err != nil {
		return "", fmt.Errorf("request failed: %w", err)
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		return "", fmt.Errorf("read response: %w", err)
	}
	if resp.StatusCode >= 400 {
		return string(data), fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	return string(data), nil
}

// ---- JWT Utilities ----

// ParseJWTExpiry parses the exp claim from a JWT token without verifying the signature.
func ParseJWTExpiry(tokenStr string) (time.Time, error) {
	payload, err := jwtPayload(tokenStr)
	if err != nil {
		return time.Time{}, err
	}
	var claims struct {
		Exp int64 `json:"exp"`
	}
	if err := json.Unmarshal(payload, &claims); err != nil {
		return time.Time{}, fmt.Errorf("parse claims: %w", err)
	}
	if claims.Exp == 0 {
		return time.Time{}, fmt.Errorf("no exp claim in token")
	}
	return time.Unix(claims.Exp, 0), nil
}

// ParseJWTAccountID decodes the stable server account ID for local state
// namespacing. This is not authorization; the Relay verifies the token.
func ParseJWTAccountID(tokenStr string) (string, error) {
	payload, err := jwtPayload(tokenStr)
	if err != nil {
		return "", err
	}
	var claims struct {
		UserID int64 `json:"userId"`
	}
	if err := json.Unmarshal(payload, &claims); err != nil {
		return "", fmt.Errorf("parse account claim: %w", err)
	}
	if claims.UserID <= 0 {
		return "", fmt.Errorf("no valid userId claim in token")
	}
	return fmt.Sprintf("%d", claims.UserID), nil
}

// ParseJWTEmail returns the authenticated account email embedded in a JWT.
// Like ParseJWTExpiry, it only decodes the locally held token; the relay
// remains authoritative for token signature validation and account identity.
func ParseJWTEmail(tokenStr string) (string, error) {
	payload, err := jwtPayload(tokenStr)
	if err != nil {
		return "", err
	}
	var claims struct {
		Email string `json:"email"`
	}
	if err := json.Unmarshal(payload, &claims); err != nil {
		return "", fmt.Errorf("parse claims: %w", err)
	}
	if claims.Email == "" {
		return "", fmt.Errorf("no email claim in token")
	}
	return claims.Email, nil
}

func jwtPayload(tokenStr string) ([]byte, error) {
	parts := strings.Split(tokenStr, ".")
	if len(parts) != 3 {
		return nil, fmt.Errorf("invalid JWT format")
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return nil, fmt.Errorf("decode payload: %w", err)
	}
	return payload, nil
}

// ErrRegistrationCheckUnsupported identifies Relays predating the read-only probe.
var ErrRegistrationCheckUnsupported = errors.New("relay does not support checking host registration")

func CheckDaemonRegistration(ctx context.Context, baseURL, accessToken, daemonID string) (string, error) {
	raw, err := json.Marshal(map[string]string{"daemon_id": daemonID})
	if err != nil {
		return "", err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/api/daemons/check-registration", bytes.NewReader(raw))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+accessToken)
	client := http.Client{Timeout: 8 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return "", ErrRegistrationCheckUnsupported
	}
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("registration check: HTTP %d", resp.StatusCode)
	}
	var result struct {
		Allowed *bool  `json:"allowed"`
		Reason  string `json:"reason"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4096)).Decode(&result); err != nil {
		return "", err
	}
	if result.Allowed == nil || (!*result.Allowed && result.Reason == "") || (*result.Allowed && result.Reason != "") {
		return "", errors.New("invalid registration decision")
	}
	return result.Reason, nil
}

// ---- Helpers ----

func postJSON(url string, body map[string]string) (map[string]any, error) {
	return postJSONContext(context.Background(), url, body)
}

func postJSONContext(ctx context.Context, url string, body map[string]string) (map[string]any, error) {
	raw, err := json.Marshal(body)
	if err != nil {
		return nil, fmt.Errorf("marshal body: %w", err)
	}
	req, err := http.NewRequestWithContext(ctx, "POST", url, bytes.NewReader(raw))
	if err != nil {
		return nil, fmt.Errorf("create request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("request failed: %w", err)
	}
	defer resp.Body.Close()

	data, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, fmt.Errorf("read response: %w", err)
	}

	var result map[string]any
	if err := json.Unmarshal(data, &result); err != nil {
		return nil, fmt.Errorf("parse response: %w", err)
	}

	if resp.StatusCode >= 400 {
		if msg, ok := result["error"].(string); ok {
			return result, &httpResponseError{status: resp.StatusCode, message: msg}
		}
		return result, &httpResponseError{status: resp.StatusCode, message: fmt.Sprintf("HTTP %d", resp.StatusCode)}
	}

	return result, nil
}

func stringField(m map[string]any, key string) string {
	s, _ := m[key].(string)
	return s
}

func intField(m map[string]any, key string) int {
	switch v := m[key].(type) {
	case float64:
		return int(v)
	case int:
		return v
	}
	return 0
}
