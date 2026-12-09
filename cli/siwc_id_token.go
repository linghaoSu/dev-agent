package main

import (
	"context"
	"crypto"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"math/big"
	"net/http"
	"slices"
	"strings"
	"time"
)

type siwcIdentity struct {
	Issuer        string          `json:"iss"`
	Subject       string          `json:"sub"`
	Audience      json.RawMessage `json:"aud"`
	Party         string          `json:"azp"`
	Expires       int64           `json:"exp"`
	Nonce         string          `json:"nonce"`
	Email         string          `json:"email"`
	EmailVerified bool            `json:"email_verified"`
}

func validateSIWCIDToken(ctx context.Context, client *http.Client, token, clientID, nonce string, now time.Time) (siwcIdentity, error) {
	invalid := errors.New("ChatGPT ID token failed validation")
	parts := strings.Split(token, ".")
	var header struct {
		Algorithm string `json:"alg"`
		KeyID     string `json:"kid"`
	}
	decode := base64.RawURLEncoding.DecodeString
	if len(token) > 64<<10 || len(parts) != 3 {
		return siwcIdentity{}, invalid
	}
	headerBytes, headerErr := decode(parts[0])
	payload, payloadErr := decode(parts[1])
	signature, signatureErr := decode(parts[2])
	if headerErr != nil || payloadErr != nil || signatureErr != nil || json.Unmarshal(headerBytes, &header) != nil ||
		header.Algorithm != "RS256" || header.KeyID == "" {
		return siwcIdentity{}, invalid
	}
	var jwks struct {
		Keys []struct {
			ID        string `json:"kid"`
			Type      string `json:"kty"`
			Use       string `json:"use"`
			Algorithm string `json:"alg"`
			Modulus   string `json:"n"`
			Exponent  string `json:"e"`
		} `json:"keys"`
	}
	if err := fetchSIWCJSON(ctx, client, "/.well-known/jwks.json", nil, &jwks); err != nil {
		return siwcIdentity{}, errors.New("cannot fetch ChatGPT ID token verification keys")
	}
	hash := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	verified := false
	for _, key := range jwks.Keys {
		if key.ID != header.KeyID || key.Type != "RSA" || (key.Use != "" && key.Use != "sig") ||
			(key.Algorithm != "" && key.Algorithm != "RS256") {
			continue
		}
		n, nErr := decode(key.Modulus)
		e, eErr := decode(key.Exponent)
		modulus, exponent := new(big.Int).SetBytes(n), new(big.Int).SetBytes(e)
		if nErr != nil || eErr != nil || modulus.BitLen() < 2048 || modulus.BitLen() > 8192 ||
			exponent.BitLen() > 31 || exponent.Int64() < 3 || exponent.Bit(0) == 0 {
			continue
		}
		publicKey := &rsa.PublicKey{N: modulus, E: int(exponent.Int64())}
		if rsa.VerifyPKCS1v15(publicKey, crypto.SHA256, hash[:], signature) == nil {
			verified = true
			break
		}
	}
	var identity siwcIdentity
	if !verified || json.Unmarshal(payload, &identity) != nil || identity.Issuer != siwcIssuer ||
		identity.Expires <= now.Unix() || strings.TrimSpace(identity.Subject) == "" ||
		subtle.ConstantTimeCompare([]byte(identity.Nonce), []byte(nonce)) != 1 {
		return siwcIdentity{}, invalid
	}
	var audiences []string
	var audience string
	if json.Unmarshal(identity.Audience, &audience) == nil {
		audiences = []string{audience}
	} else if json.Unmarshal(identity.Audience, &audiences) != nil {
		return siwcIdentity{}, invalid
	}
	if !slices.Contains(audiences, clientID) || ((len(audiences) > 1 || identity.Party != "") && identity.Party != clientID) {
		return siwcIdentity{}, invalid
	}
	if !identity.EmailVerified {
		identity.Email = ""
	}
	return identity, nil
}
