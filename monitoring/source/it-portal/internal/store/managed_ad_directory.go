package store

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
)

// Only observations made with the current installation's AD login configuration
// enter the module directory. The independent AD group synchronizer has no such
// revision. Personal workspace IDs use the full subject, including the domain.
const managedADAccounts = `SELECT e.subject, e.body->>'name', e.body->>'account_state',
       e.revision, (e.body->>'last_success_at')::timestamptz, a.revision
  FROM org_employees e JOIN ad_login_settings a
    ON a.singleton AND e.body->>'managed_ad_revision'=a.revision::text
 WHERE e.provider='ad' AND e.subject='ad:'||e.provider_namespace||':'||encode(e.object_guid,'hex')`

func scanDirectoryProjection(row pgx.Row) (account localDirectoryAccount, err error) {
	err = row.Scan(&account.Subject, &account.Name, &account.State, &account.Revision, &account.ObservedAt, &account.ManagedADRevision)
	if err == nil && (account.ObservedAt.IsZero() || account.Revision < 1 || account.Revision > maxLocalDirectoryRevision) {
		return account, ErrInvalid
	}
	return account, translate(err)
}

// PublishManagedADAccount runs in the employee writer's transaction. Both
// providers hold the same advisory lock while allocating directory cursors.
func PublishManagedADAccount(ctx context.Context, tx pgx.Tx, subject string, now time.Time) error {
	account, err := scanDirectoryProjection(tx.QueryRow(ctx, managedADAccounts+" AND e.subject=$1", subject))
	if err != nil {
		return err
	}
	return publishDirectoryAccount(ctx, tx, account, now)
}
