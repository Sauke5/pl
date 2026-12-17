package organization

import (
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"pl/portal/internal/store"
)

// ConfirmManagedAD accepts only a successful service-account lookup by GUID
// from the current managed AD settings. No group mappings or application roles
// are inferred from the portal session.
func (s *Store) ConfirmManagedAD(ctx context.Context, subject, name string, settingsRevision int64, observed time.Time) error {
	parts := strings.Split(subject, ":")
	if len(parts) != 3 || parts[0] != "ad" || !validNamespace(parts[1]) || !validText(name) || settingsRevision < 1 || observed.IsZero() {
		return ErrInvalid
	}
	guid, err := hex.DecodeString(parts[2])
	if err != nil || len(guid) != 16 || hex.EncodeToString(guid) != parts[2] {
		return ErrInvalid
	}
	tx, err := beginWrite(ctx, s.pool)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var revision int64
	err = tx.QueryRow(ctx, "SELECT revision FROM ad_login_settings WHERE singleton FOR SHARE").Scan(&revision)
	if errors.Is(err, pgx.ErrNoRows) || err == nil && revision != settingsRevision {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	r, err := readEmployeeRecord(ctx, tx, subject)
	var previous *Identity
	switch {
	case errors.Is(err, ErrNotFound):
		r = EmployeeRecord{Provider: "ad", ProviderNamespace: parts[1], ObjectGUID: guid}
	case err != nil:
		return err
	default:
		old := r.Identity
		if r.Provider != "ad" || r.ProviderNamespace != parts[1] || !bytes.Equal(r.ObjectGUID, guid) ||
			old.ManagedADRevision == 0 || old.Subject != subject || len(old.Department.CandidateIDs) != 0 || len(old.HeadDepartmentIDs) != 0 {
			return ErrConflict
		}
		// Another request may have already published a newer observation.
		if !observed.After(old.LastSuccessAt) {
			return nil
		}
		previous = &old
	}
	r.Identity = Identity{Subject: subject, Name: name, AccountState: Active, ManagedADRevision: revision, LastSuccessAt: observed.UTC()}
	next, err := persistEmployee(ctx, tx, r, previous, "managed-ad", observed)
	if err != nil {
		return err
	}
	if previous == nil || next.Revision != previous.Revision {
		if err = store.PublishManagedADAccount(ctx, tx, subject, observed); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}
