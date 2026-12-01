# Private API key requests

Start the app with a fake Proton Pass CLI in a fresh isolated home:

```sh
GOBLIN_TRY_TASK_SECRETS=1 bun run try issue-1011
```

Open the URL it prints. Send `[request-secret Weather service]` in the
chat. The card should appear outside Worked and ask for an API key. Use
only throwaway text in the **API key** field. The field is masked. Press
Enter in the field or click **Save to Proton Pass**. The card says
**Saved to Proton Pass** and a new turn starts with the `pass://`
reference only. After reload, the card still says **Saved to Proton
Pass**. Send `[request-secret Backup service]` and select **Dismiss
request**. It closes without a write or a continuation.

Check `state/fake-task-pass.log` in the isolated home: there is one
`create` entry for the saved request. Check the state database and logs
for the absence of the submitted text. In the automated app test,
the fake model's actual request body is checked too. This proves the app
path through a fake CLI, not live Proton Pass writes, grants or resolution.
