# Private API key requests

Start the app with a fake Proton Pass CLI in a fresh isolated home:

```sh
GOBLIN_TRY_TASK_SECRETS=1 bun run try issue-1011
```

Open the URL it prints. Send `[request-secret Weather service]` in the
chat. The card should appear outside Worked and ask for an API key. Use
only throwaway text in the **API key** field. The field is masked. Press
Enter in the field or click **Save to Proton Pass**. The card says
**Key ready in Proton Pass** and a new turn starts with the `pass://`
reference only. After reload, the card still says **Key ready in Proton
Pass**. Save a second throwaway key and check that its `pass://` reference
differs from the first. Open a third request and select **Dismiss request**.
It closes without a write or a continuation.

Send another `[request-secret Weather service]`. Click **Choose from Proton Pass**,
check the standing-access notice, and choose the first saved item. The same
reference resumes the chat. The CLI log shows two lists and no additional create.

Give two fake items the same title in the isolated vault. Open the picker
in a new request. It should tell you to rename the items and show no **Use**
button for that title. Items with unique titles remain available. Rename
one of the fake items, click **Refresh list**, and check that you can now
choose either item by its title. Repeat with a composed and decomposed
accent and with invisible controls such as a word joiner, DEL, or an
interlinear annotation mark. Tabs and line breaks compare as spaces. A
title with only invisible characters should show the blank-title notice.

To check chat ownership, branch from a reply with an open key request.
In the branch the card says **This request belongs to another chat.**
There is no field and no Dismiss button. The original chat's form stays open.

Check `state/fake-task-pass.log` in the isolated home: there is one
`create` entry per saved request. Check the state database and logs for the
absence of the submitted text. For a manual model-context check, put a
local logging proxy in front of the fake model and inspect the full request
bodies. `fake-model.log` records request lines only, not bodies. Capture
throwaway inputs only. The automated app test inspects requests directly
at the fake model boundary.

## Use a saved reference

The automated app test runs the real Bash tool with two saved references.
It checks that the child command gets the correct values and that neither
value reaches the model, chat or logs. To check one reference manually
from a shell, copy just the fake `pass://` reference into `REF`:

```sh
(
  cd /tmp/goblin-verify/issue-1011/state || exit
  env -i PATH="$PATH" PROTON_PASS_SESSION_DIR="$PWD/pass-cli-task" \
    PROTON_PASS_AGENT_REASON="Verify the isolated key form" API_KEY="$REF" \
    ../fake-task-bin/pass-cli run -- /bin/bash -c \
    '[[ -n "$API_KEY" && "$API_KEY" != pass://* ]] && printf "Reference resolved\n"'
)
```

This uses only the fake CLI, not live Proton Pass writes, grants or resolution.

## The pass-cli skill's session guard

The guard in `deploy/skills/pass-cli/SKILL.md` checks `pass-cli info --output json`
for the exact token name `[Agent] goblin-dev`. Both fakes find the session folder
from `GOBLIN_HOME` (`$GOBLIN_HOME/state/pass-cli-task`), not from the current
directory, so the guard works from any directory the Bash tool starts in. A
renewal (`pass-keys login goblin-task`) recreates that same folder. The modes
`owner` and `other` below make the guard fail with "could not be renewed". Run the
guard block from the skill through Goblin's Bash tool with the fake's `fake-task-bin`
first on `PATH` (the instance already does this).

## Ended session

Write `state/pass-cli-task/.ended` inside the isolated home to make the
fake `info` fail. The next save runs the fake `pass-keys login goblin-task`
once (see `state/fake-pass-keys-ledger.log`: one `login goblin-task` argv,
`goblinHome: true`, `protonPass: false`), clears the marker and still
saves.

A missing session works the same way: rename `state/pass-cli-task` inside
the isolated home, then save again. The next save recreates the folder
with mode `700`, runs the fake `pass-keys login goblin-task` once (same
ledger line) and still saves. Items saved before the move no longer
resolve — the fake keeps them in the session folder.

## Failure modes

Write one mode into `state/fake-task-pass-mode` in the isolated home. Use a
fresh request for each failed save. Empty the file to restore normal behavior.

| Mode | Fake response | Expected app result |
| --- | --- | --- |
| `failed` | Create returns the throwaway value on stdout and stderr, then exits nonzero. | Save is uncertain; the value is not shown or logged. |
| `echo` | Create exits zero but returns the throwaway value instead of an item ID. | Save is uncertain; the value is not used as a reference. |
| `owner` | Session reports a non-Agent token. | Save is blocked before create; the request stays open. |
| `other` | Session reports a different Agent. | Save is blocked before create; the request stays open. |

Stop the isolated app with `bun run try down issue-1011`.
