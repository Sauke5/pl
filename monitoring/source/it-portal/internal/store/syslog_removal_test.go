package store_test

import (
	"context"
	"errors"
	"testing"

	"github.com/google/uuid"
	"pl/portal/internal/model"
	"pl/portal/internal/modules"
	"pl/portal/internal/store"
)

type syslogRemovalController struct {
	calls []modules.Operation
	state string
}

func (c *syslogRemovalController) Apply(_ context.Context, op modules.Operation) (modules.Observation, error) {
	c.calls = append(c.calls, op)
	if op.Action == "remove" && len(c.calls) == 1 {
		if c.state == "running" {
			return modules.Observation{}, errors.New("remove failed")
		}
		return modules.Observation{}, context.DeadlineExceeded
	}
	if c.state == "wrong-operation" {
		return modules.Observation{OperationID: uuid.NewString(), State: "absent"}, nil
	}
	return modules.Observation{OperationID: op.OperationID, State: c.state}, nil
}

func TestSyslogRemovalRecovery(t *testing.T) {
	for _, scenario := range []string{"absent", "running", "wrong-operation", "demoted"} {
		t.Run(scenario, func(t *testing.T) {
			ctx := context.Background()
			s := store.OpenTestStore(t)
			actor := "local:" + uuid.NewString()
			if _, err := s.Pool.Exec(ctx, "INSERT INTO local_users(id,username,name,admin,password_hash) VALUES($1,'admin','Admin',true,'fixture')", actor); err != nil {
				t.Fatal(err)
			}
			input := model.ModuleRequest{ModuleID: "syslog", Mode: "local", Name: "Syslog"}
			instance, install, err := s.QueueModule(ctx, actor, uuid.NewString(), "", "install", input)
			if err != nil {
				t.Fatal(err)
			}
			instance.ObservedState, install.Status = "running", "succeeded"
			install.Result = map[string]any{"instance": instance}
			if err = s.Finish(ctx, install); err != nil {
				t.Fatal(err)
			}
			controller := &syslogRemovalController{state: scenario}
			manager := modules.New(s, controller)
			finish := func(job model.Job, success bool) {
				t.Helper()
				result, execErr := manager.Execute(ctx, job)
				if success != (execErr == nil) {
					t.Fatalf("unexpected %s result: %v", job.Parameters["action"], execErr)
				}
				job.Result, job.Status = result, "succeeded"
				if execErr != nil {
					job.Status, job.Error = "failed", execErr.Error()
					if errors.Is(execErr, context.DeadlineExceeded) {
						job.Status = "unknown"
					}
				}
				if err := s.Finish(ctx, job); err != nil {
					t.Fatal(err)
				}
			}
			confirmation := model.ModuleRequest{ConfirmName: input.Name}
			_, removal, err := s.QueueModule(ctx, actor, uuid.NewString(), instance.ID, "remove", confirmation)
			if err != nil {
				t.Fatal(err)
			}
			claimed, err := s.ClaimLane(ctx, false)
			if err != nil || claimed.ID != removal.ID {
				t.Fatalf("remove not claimed: %+v %v", claimed, err)
			}
			if err = s.Recover(ctx); err != nil {
				t.Fatal(err)
			}
			removal, err = s.ClaimLane(ctx, false)
			if err != nil || removal.ID != claimed.ID || removal.Parameters["recovered"] != true {
				t.Fatalf("remove identity lost on restart: %+v %v", removal, err)
			}
			finish(removal, false)
			if _, _, err = s.QueueModule(ctx, actor, uuid.NewString(), "", "install", input); err == nil {
				t.Fatal("duplicate Syslog installation accepted before confirming removal")
			}
			if _, _, err = s.QueueModule(ctx, "system:modules", uuid.NewString(), instance.ID, "refresh", model.ModuleRequest{}); !errors.Is(err, store.ErrConflict) {
				t.Fatalf("generic observer admitted after removal: %v", err)
			}
			manager.Schedule(ctx)
			manager.Schedule(ctx)
			check, err := s.ClaimLane(ctx, true)
			if err != nil || check.Actor != actor || check.Parameters["action"] != "refresh" || check.Parameters["instance_id"] != instance.ID {
				t.Fatalf("missing original actor's Syslog removal check: %+v %v", check, err)
			}
			if scenario == "demoted" {
				if _, err = s.Pool.Exec(ctx, "UPDATE local_users SET admin=false WHERE id=$1", actor); err != nil {
					t.Fatal(err)
				}
			}
			finish(check, scenario == "absent")
			manager.Schedule(ctx)
			if _, err = s.Claim(ctx); !errors.Is(err, store.ErrNotFound) {
				t.Fatalf("unexpected additional operation: %v", err)
			}
			if scenario == "demoted" {
				if len(controller.calls) != 1 {
					t.Fatal("controller contacted after demotion")
				}
			} else if len(controller.calls) != 2 || controller.calls[1] != (modules.Operation{
				OperationID: check.ID, ModuleID: "syslog", InstanceID: instance.ID, Action: "refresh",
			}) {
				t.Fatalf("expected a single typed observation: %+v", controller.calls)
			}
			if scenario != "absent" {
				if _, _, err = s.QueueModule(ctx, "local-admin", uuid.NewString(), "", "install", input); err == nil {
					t.Fatal("installation admitted without a confirmed absence")
				}
				if _, _, err = s.QueueModule(ctx, "local-admin", uuid.NewString(), instance.ID, "remove", model.ModuleRequest{}); !errors.Is(err, store.ErrInvalid) {
					t.Fatalf("retry without confirmation: %v", err)
				}
				_, retry, err := s.QueueModule(ctx, "local-admin", uuid.NewString(), instance.ID, "remove", confirmation)
				if err != nil {
					t.Fatal(err)
				}
				controller.state = "absent"
				finish(retry, true)
			}
			if tombstone, err := store.Get[model.ModuleInstance](ctx, s, "module_tombstone", instance.ID); err != nil || tombstone.ObservedState != "absent" {
				t.Fatalf("removal was not committed: %+v %v", tombstone, err)
			}
			next, _, err := s.QueueModule(ctx, "local-admin", uuid.NewString(), "", "install", input)
			if err != nil || next.ID == instance.ID {
				t.Fatalf("reinstallation blocked: %+v %v", next, err)
			}
		})
	}
}
