package server

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"pl/portal/internal/model"
	"pl/portal/internal/organization"
	"pl/portal/internal/store"
)

func TestDoskaManagedADFirstOpen(t *testing.T) {
	f := &adFixture{}
	s, admin, input := managedADFixture(t, f)
	s.Config.PortableRelease = true
	s.Config.LocalAdminHashFile = "configured-test-hash-file"
	apiDecode[adSettingsResponse](t, adSettingsCall(s, admin, "PUT", "/api/v1/settings/ad", input, nil), 200)
	sub, err := organization.ADSubject(input.BaseDN, doskaTestUserGUID[:])
	if err != nil {
		t.Fatal(err)
	}
	directory := func(path string) *httptest.ResponseRecorder {
		return localDirectoryRequest(s, "machine:doska-directory-local", "/api/v1/doska-directory/"+path)
	}
	before := apiDecode[store.LocalDirectoryPage](t, directory("employees"), 200)
	if len(before.Items) != 1 || before.ChangesCursor == "" {
		t.Fatal("expected only the local administrator before first AD access")
	}
	login := apiCall(s, apiIdentity{}, "POST", "/auth/ad", map[string]string{"username": "test.user", "password": "fixture-password"}, nil)
	if login.Code != 200 || len(login.Result().Cookies()) != 1 {
		t.Fatal("AD login", login.Code, login.Body.String())
	}
	who := apiIdentity{cookie: login.Result().Cookies()[0]}
	key := bytes.Repeat([]byte{7}, 32)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/doska/" {
			w.Header().Set("Content-Type", "text/html")
			w.WriteHeader(200)
			return
		}
		var claims gatewayIdentity
		assertion := r.Header.Get(gatewayAssertionHeader)
		data, err := base64.RawURLEncoding.DecodeString(assertion)
		if err != nil || json.Unmarshal(data, &claims) != nil || claims.Subject != sub || claims.Admin ||
			r.Header.Get(gatewaySignatureHeader) != gatewayMAC(key, "pl-gateway-v2\n"+assertion) {
			t.Error("wrong signed AD identity")
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer upstream.Close()
	s.doskaHandler, err = s.DoskaGateway(DoskaGatewayConfig{APIUpstream: upstream.URL, WebUpstream: upstream.URL, Key: key, Manifest: doskaGatewayTestManifest(), Transport: http.DefaultTransport})
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"/doska/", "/doska/api/doska/context"} {
		if w := apiCall(s, who, "GET", path, nil, nil); w.Code != 200 {
			t.Fatalf("%s: %d %s", path, w.Code, w.Body.String())
		}
	}
	result := directory("identity?sub=" + sub)
	id := apiDecode[store.LocalDirectoryIdentity](t, result, 200)
	if id.Subject != sub || id.Name != "Test User" || id.State != "active" || id.PrimaryDepartmentID == nil || len(id.HeadDepartmentIDs) != 0 ||
		id.Revision < 1 || !id.ValidUntil.After(time.Now()) || strings.Contains(result.Body.String(), "admin") {
		t.Fatal("wrong AD identity or project authority", id)
	}
	local := apiDecode[store.LocalDirectoryIdentity](t, directory("identity?sub=local-admin"), 200)
	if local.PrimaryDepartmentID == nil || *local.PrimaryDepartmentID == *id.PrimaryDepartmentID {
		t.Fatal("personal workspaces merged")
	}
	for _, tc := range []struct{ path, want string }{{"employees", sub}, {"departments", *id.PrimaryDepartmentID}, {"changes?after=" + before.ChangesCursor, sub}} {
		w := directory(tc.path)
		page := apiDecode[store.LocalDirectoryPage](t, w, 200)
		if len(page.Items) != 2 || !strings.Contains(w.Body.String(), tc.want) || strings.Contains(w.Body.String(), input.BindUsername) || strings.Contains(w.Body.String(), input.Password) {
			t.Fatal("unexpected directory page", tc.path, len(page.Items))
		}
		if strings.HasPrefix(tc.path, "changes") && (!bytes.Contains(page.Items[0], []byte("department.changed")) || !bytes.Contains(page.Items[1], []byte("identity.changed"))) {
			t.Fatal("workspace must precede identity in the feed")
		}
	}
	otherSub, err := organization.ADSubject("OU=Other,"+input.BaseDN, doskaTestUserGUID[:])
	if err != nil {
		t.Fatal(err)
	}
	if w := directory("identity?sub=" + otherSub); w.Code != 404 {
		t.Fatal("another AD namespace accepted", w.Code)
	}
	f.mu.Lock()
	f.disabled = true
	f.mu.Unlock()
	if w := apiCall(s, who, "GET", "/doska/api/doska/context", nil, nil); w.Code != 401 {
		t.Fatal("disabled AD user retained access", w.Code)
	}
	again := apiDecode[store.LocalDirectoryIdentity](t, directory("identity?sub="+sub), 200)
	if again.ValidUntil.After(id.ValidUntil) {
		t.Fatal("directory read renewed the AD observation")
	}
	input.Revision = 1
	apiDecode[adSettingsResponse](t, adSettingsCall(s, admin, "PUT", "/api/v1/settings/ad", input, nil), 200)
	if w := directory("identity?sub=" + sub); w.Code != 404 {
		t.Fatal("superseded AD settings retained an active identity", w.Code)
	}
	var localUsers int
	if err := s.Store.Pool.QueryRow(context.Background(), "SELECT count(*) FROM local_users").Scan(&localUsers); err != nil || localUsers != 0 {
		t.Fatal("AD access created a local user", err, localUsers)
	}
}

func TestDoskaManagedADObservation(t *testing.T) {
	ctx := context.Background()
	s, admin, input := managedADFixture(t, &adFixture{})
	s.Config.PortableRelease = true
	apiDecode[adSettingsResponse](t, adSettingsCall(s, admin, "PUT", "/api/v1/settings/ad", input, nil), 200)
	sub, err := organization.ADSubject(input.BaseDN, doskaTestUserGUID[:])
	if err != nil {
		t.Fatal(err)
	}
	g := &doskaGateway{server: s}
	org := organization.NewStore(s.Store.Pool)
	now := time.Now().UTC().Truncate(time.Microsecond)
	before, err := org.ListEmployees(ctx, "", 10, now)
	if err != nil {
		t.Fatal(err)
	}
	sess := session{User: model.User{ID: sub, Name: "Test User", Admin: true}}
	if _, err := g.sessionIdentity(ctx, sess, now); !errors.Is(err, errDoskaIdentityDenied) {
		t.Fatal("session alone granted directory access", err)
	}
	if err := org.ConfirmManagedAD(ctx, sub, sess.User.Name, 2, now); !errors.Is(err, organization.ErrNotFound) {
		t.Fatal("unverified settings revision", err)
	}
	if err := org.ConfirmManagedAD(ctx, sub, sess.User.Name, 1, now.Add(-10*time.Minute)); err != nil {
		t.Fatal(err)
	}
	expired, err := g.identity(ctx, sub, now)
	if !errors.Is(err, errDoskaIdentityDenied) || expired.Fresh || !expired.ValidUntil.Equal(now) {
		t.Fatal("stale observation was extended", expired, err)
	}
	sess.verifiedADRevision = 1
	fresh, err := g.sessionIdentity(ctx, sess, now)
	if err != nil || fresh.Revision != expired.Revision || !fresh.LastSuccessAt.Equal(now) ||
		!fresh.DepartmentEligible || len(fresh.HeadDepartmentIDs) != 0 {
		t.Fatal("unexpected renewal or permissions", fresh, err)
	}
	sess.User.Name = "Новое имя"
	renamed, err := g.sessionIdentity(ctx, sess, time.Now())
	if err != nil || renamed.Name != sess.User.Name || renamed.Revision != fresh.Revision+1 ||
		!renamed.DepartmentEligible || *renamed.Department.PrimaryDepartmentID != *fresh.Department.PrimaryDepartmentID {
		t.Fatal("rename lost the workspace or revision", renamed, err)
	}
	// A settings update invalidates previous observations even for the same GUID.
	input.Revision = 1
	apiDecode[adSettingsResponse](t, adSettingsCall(s, admin, "PUT", "/api/v1/settings/ad", input, nil), 200)
	if _, err := g.sessionIdentity(ctx, sess, time.Now()); !errors.Is(err, organization.ErrNotFound) {
		t.Fatal("previous settings revision still authorized", err)
	}
	sess.verifiedADRevision = 2
	current, err := g.sessionIdentity(ctx, sess, time.Now())
	if err != nil || current.Revision != renamed.Revision+1 || current.ManagedADRevision != 2 {
		t.Fatal("new settings did not supersede the old identity", current, err)
	}
	// The separate group synchronizer must not inherit the module's users.
	if _, err := org.Lookup(ctx, sub, time.Now()); !errors.Is(err, organization.ErrNotFound) {
		t.Fatal("group directory returned a managed login", err)
	}
	if page, err := org.ListEmployees(ctx, "", 10, time.Now()); err != nil || len(page.Items) != 0 {
		t.Fatal("group directory snapshot included a managed login", err)
	}
	if changes, err := org.Changes(ctx, before.ChangesCursor, 10); err != nil || len(changes.Items) != 0 {
		t.Fatal("group directory changes included a managed login", err)
	}
	namespace := strings.Split(sub, ":")[1]
	if _, err := org.ADPlan(ctx, namespace, sub, "", 10); !errors.Is(err, organization.ErrNotFound) {
		t.Fatal("group synchronizer selected a managed login", err)
	}
	if _, err := org.RegisterADLogin(ctx, sub, "Other source", namespace, now); !errors.Is(err, organization.ErrConflict) {
		t.Fatal("group synchronizer overwrote a managed login", err)
	}
	// Existing group-synchronized records have a different source of authority.
	other := doskaTestUserGUID
	other[0]++
	otherSub, err := organization.ADSubject(input.BaseDN, other[:])
	if err != nil {
		t.Fatal(err)
	}
	if _, err = org.RegisterADLogin(ctx, otherSub, "Other", namespace, now); err != nil {
		t.Fatal(err)
	}
	sess.User.ID = otherSub
	if _, err := g.sessionIdentity(ctx, sess, time.Now()); !errors.Is(err, organization.ErrConflict) {
		t.Fatal("replaced a separately synchronized identity", err)
	}
}
