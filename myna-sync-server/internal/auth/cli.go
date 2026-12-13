package auth

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"strings"
	"time"
)

func generateJTI() (string, error) {
	var buf [16]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return "", fmt.Errorf("generate jti: %w", err)
	}
	return hex.EncodeToString(buf[:]), nil
}

// RunTokenMint implements the `token mint` CLI subcommand and writes only `<token>\n` to stdout.
func RunTokenMint(args []string, secret []byte, stdout io.Writer) error {
	fs := flag.NewFlagSet("token mint", flag.ContinueOnError)
	fs.SetOutput(io.Discard)

	user := fs.String("user", "", "user ID (sub) matching ^[a-zA-Z0-9_-]{1,64}$")
	maxFileMB := fs.Int64("max-file-mb", 0, "optional per-token max file size in MB")
	ttl := fs.Duration("ttl", 0, "optional token lifetime duration (0 = non-expiring)")

	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() > 0 {
		return fmt.Errorf("unexpected arguments: %v", fs.Args())
	}
	if *user == "" {
		return errors.New("--user is required")
	}
	if *ttl < 0 {
		return errors.New("--ttl must be non-negative")
	}
	if *maxFileMB < 0 {
		return errors.New("--max-file-mb must be non-negative")
	}
	if len(secret) == 0 {
		return errors.New("signing secret is required")
	}
	if stdout == nil {
		return errors.New("stdout writer is required")
	}

	jti, err := generateJTI()
	if err != nil {
		return err
	}

	now := time.Now()
	claims := Claims{
		Sub:       *user,
		Jti:       jti,
		Iat:       now.Unix(),
		MaxFileMB: *maxFileMB,
	}
	if *ttl > 0 {
		claims.Exp = now.Add(*ttl).Unix()
	}

	token, err := MintToken(secret, claims)
	if err != nil {
		return err
	}

	_, err = fmt.Fprintf(stdout, "%s\n", token)
	return err
}

// TokenInspectOutput represents the structured JSON output of `token inspect`.
type TokenInspectOutput struct {
	UserID          string `json:"userId"`
	JTI             string `json:"jti"`
	IssuedAt        string `json:"issuedAt"`
	ExpiresAt       string `json:"expiresAt"`
	Expired         bool   `json:"expired"`
	MaxFileMB       int64  `json:"maxFileMB"`
	SignatureValid  *bool  `json:"signatureValid,omitempty"`
	SignatureStatus string `json:"signatureStatus"`
}

// RunTokenInspect implements the `token inspect` CLI subcommand.
func RunTokenInspect(args []string, secret []byte, stdout io.Writer) error {
	fs := flag.NewFlagSet("token inspect", flag.ContinueOnError)
	fs.SetOutput(io.Discard)

	tokenFlag := fs.String("token", "", "Bearer token string to inspect")
	noVerify := fs.Bool("no-verify", false, "skip HMAC signature verification")

	if err := fs.Parse(args); err != nil {
		return err
	}

	tok := strings.TrimSpace(*tokenFlag)
	if fs.NArg() > 1 {
		return fmt.Errorf("unexpected arguments: %v", fs.Args())
	}
	if fs.NArg() == 1 {
		if tok != "" {
			return errors.New("cannot specify both --token and a positional token argument")
		}
		tok = strings.TrimSpace(fs.Arg(0))
	}
	if tok == "" {
		return errors.New("--token or positional token argument is required")
	}
	if stdout == nil {
		return errors.New("stdout writer is required")
	}

	claims, signingInput, sig, err := ParseTokenUnverified(tok)
	if err != nil {
		return err
	}

	issuedAt := time.Unix(claims.Iat, 0).UTC().Format(time.RFC3339)
	expiresAt := "never"
	expired := false
	if claims.Exp > 0 {
		expiresAt = time.Unix(claims.Exp, 0).UTC().Format(time.RFC3339)
		expired = time.Now().Unix() >= claims.Exp
	}

	var sigValidPtr *bool
	sigStatus := "unverified"
	if !*noVerify {
		if len(secret) == 0 {
			sigStatus = "unverified (MYNA_AUTH_SECRET not set)"
		} else {
			valid := hmac.Equal(sig, computeMAC(secret, signingInput))
			sigValidPtr = &valid
			if valid {
				sigStatus = "valid"
			} else {
				sigStatus = "invalid"
			}
		}
	}

	out := TokenInspectOutput{
		UserID:          claims.Sub,
		JTI:             claims.Jti,
		IssuedAt:        issuedAt,
		ExpiresAt:       expiresAt,
		Expired:         expired,
		MaxFileMB:       claims.MaxFileMB,
		SignatureValid:  sigValidPtr,
		SignatureStatus: sigStatus,
	}

	encoded, err := json.MarshalIndent(out, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal inspect output: %w", err)
	}
	_, err = fmt.Fprintf(stdout, "%s\n", encoded)
	return err
}

// RunTokenRevoke implements the `token revoke` CLI subcommand against RevokedListKey.
func RunTokenRevoke(ctx context.Context, args []string, read ObjectReader, write ObjectWriter, stdout io.Writer) error {
	fs := flag.NewFlagSet("token revoke", flag.ContinueOnError)
	fs.SetOutput(io.Discard)

	jti := fs.String("jti", "", "token ID (jti) to revoke")
	tokenFlag := fs.String("token", "", "Bearer token string whose jti should be revoked")

	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() > 0 {
		return fmt.Errorf("unexpected arguments: %v", fs.Args())
	}
	trimmedJTI := strings.TrimSpace(*jti)
	trimmedToken := strings.TrimSpace(*tokenFlag)
	if trimmedJTI != "" && trimmedToken != "" {
		return errors.New("--jti and --token are mutually exclusive")
	}
	if trimmedToken != "" {
		claims, _, _, err := ParseTokenUnverified(trimmedToken)
		if err != nil {
			return fmt.Errorf("parse --token: %w", err)
		}
		trimmedJTI = claims.Jti
	}
	if trimmedJTI == "" {
		return errors.New("either --jti or --token is required")
	}
	if read == nil || write == nil {
		return errors.New("object reader and writer are required")
	}
	if stdout == nil {
		return errors.New("stdout writer is required")
	}

	var list RevokedList
	data, err := read(ctx, RevokedListKey)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) && !errors.Is(err, ErrNotFound) {
			return fmt.Errorf("read %s: %w", RevokedListKey, err)
		}
	} else if len(bytes.TrimSpace(data)) > 0 {
		if err := json.Unmarshal(data, &list); err != nil {
			return fmt.Errorf("parse %s: %w", RevokedListKey, err)
		}
	}

	for _, entry := range list.Revoked {
		if entry.JTI == trimmedJTI {
			_, err := fmt.Fprintf(stdout, "token %s already revoked\n", trimmedJTI)
			return err
		}
	}

	list.Revoked = append(list.Revoked, RevokedEntry{
		JTI:       trimmedJTI,
		RevokedAt: time.Now().UTC().Format(time.RFC3339),
	})

	encoded, err := json.MarshalIndent(list, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal %s: %w", RevokedListKey, err)
	}
	encoded = append(encoded, '\n')

	if err := write(ctx, RevokedListKey, encoded); err != nil {
		return fmt.Errorf("write %s: %w", RevokedListKey, err)
	}

	_, err = fmt.Fprintf(stdout, "revoked token %s\n", trimmedJTI)
	return err
}
