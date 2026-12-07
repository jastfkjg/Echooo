# Connect Jira Cloud

Echooo uses the host’s Jira Cloud account to look up issues and prepare changes for approval. Each Echooo project has its own Jira site, project and issue type. Setup is optional.

## Configure Echooo once

1. Open the [Atlassian Developer Console](https://developer.atlassian.com/console/myapps/). Create an OAuth 2.0 integration. Under **Permissions**, add the Jira API classic scopes `read:jira-work`, `write:jira-work` and `read:jira-user`.
2. Under **Authorization → OAuth 2.0 (3LO)**, enter the callback URL. For example, use `http://localhost:8000/api/jira/callback` for local development or `https://your-echooo-domain/api/jira/callback` for deployment. Under **Settings**, copy the client ID and secret. Enable sharing under **Distribution** when inviting other testers.
3. In the local `.env`, set `PUBLIC_ORIGIN` to the exact origin used in the browser. Set `JIRA_CLIENT_ID` and `JIRA_CLIENT_SECRET`. Generate a stable encryption key with the command below and store the output in `JIRA_TOKEN_KEY`. Keep this key with your deployment secrets and backups. Echooo requests `offline_access` to refresh the user’s grant.
4. Restart Echooo with `./start.sh`. For the localhost example, open `http://localhost:8000`. The launcher's optional `--port` switch sets its own origin using `127.0.0.1`; match the registered callback and browser address if you use it. On the managed cloud deployment, put the three Jira variables in the app environment, deploy the updated image and recreate the app container. Compose supplies the public origin.

Generate a key locally using Python 3:

```sh
python3 -c "import base64, secrets; print(base64.urlsafe_b64encode(secrets.token_bytes(32)).decode())"
```

## Bind a project

1. Sign in as an Echooo owner and open **Connections → Connect Jira**. Choose the site and approve the Atlassian consent screen.
2. Select **Bind project**. Choose the Echooo project, Jira site, target project and issue type. Select **Save binding**. Each owner connects their own account. Disconnecting removes that owner's stored grant and project bindings. You can also revoke the grant under your Atlassian account's Connected apps.
3. Open a meeting in the bound Echooo project. During the meeting, action items appear below suggested questions in **Transcript**. After the meeting, open it from **Meetings** to see **Summary**. The list also offers a shortcut to pending action items from Attendee meetings.

## Review and follow up

Select **Review Jira draft** on an action item. Check the destination, issue type, assignee, date and meeting excerpt. **Confirm & create in Jira** confirms the action and submits the draft. **Keep in Echooo** records it locally. Related Jira matches and missing required fields are shown before confirmation.

The action item displays the Jira key and **Open in Jira** after a successful creation. If delivery is uncertain, use **Check delivery** to verify the ticket before retrying. Decisions and questions can also be confirmed in Summary. Expand **Details** to inspect the source, edit the item or read its review history.

See [Atlassian OAuth setup](https://developer.atlassian.com/cloud/jira/platform/oauth-2-3lo-apps/) and [Jira Cloud issue operations](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/) for provider settings and permissions.
