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
2. Select **Bind project**. Choose an unbound Echooo project, Jira site, target project and issue type. Select **Save binding**.
3. New meetings preselect `default` or the current project filter. Bind `default` to use Jira without choosing a project each time. During the meeting, action items appear below suggested questions in **Transcript**. After the meeting, open it from **Meetings** to see **Summary**. Use **Needs review** on the meeting list to find pending Jira work. The number on each meeting includes action items, comments and unconfirmed deliveries across all recordings.

Each owner connects their own account. **Test connection** checks the current authorization and site read/write scopes without writing a ticket. Project permissions can still vary. The last result and check time appear beside the connection. If access expires, choose **Reconnect** and authorize all bound sites to keep the bindings.

Use **Edit** to compare the current and proposed destinations before confirming a change. **Unbind** stops tracking for one project. **Disconnect** removes the owner's stored grant and all their bindings. Existing Jira tickets and comments stay in Jira. You can also revoke the grant under your Atlassian account's Connected apps.

## Review and follow up

During a meeting, select **Review Jira draft** on an action item in **Transcript**. Afterward, choose **Summary → Jira review** or the review shortcut on **Meetings**. A single pending item opens directly from the shortcut. The new ticket dialog shows the Jira destination, title, assignee and due date. Check the original passage under **Summary → Action items → Details**.

With a live model, you can review actions as soon as Echooo extracts them from saved speech while recording continues. A change to the source or action invalidates the old draft. Review pauses during verification of the source recording. In meetings without a Jira binding, **Review action** opens the action in **Summary**.

The queue lists unconfirmed deliveries first. Select a specific comment or action to review it. Each current draft shows whether it will create, link or update a ticket, or needs a match. **Review action** checks Jira for an action without a current draft. Opening the list itself does not prepare drafts.

- **Create in Jira** confirms the action and creates a ticket. Review possible matches first. Use **Edit fields** to choose a Jira assignee and a calendar date when a name or relative deadline needs clarification.
- **Select ticket** previews an existing issue. You can also enter a ticket key. **Link ticket** leaves Jira unchanged. To change the title, assignee or due date, choose **Edit fields**, preview the differences and select **Update in Jira**.
- **Keep in Echooo** saves the meeting action locally, even when Jira is unavailable. To revisit it, open **Summary → Details → Review Jira draft**.

Select the linked ticket key to open Jira in a new tab. The assignee and due date shown after saving reflect Jira at confirmation time. If Echooo cannot read back the details, the link still works.

## Track progress at the next meeting

When creating or continuing a meeting in a bound project, turn on **Track previous Jira tickets**. Expand the ticket count to choose the source meetings. **Include an opening recap** has a separate switch and selection. You can track tickets privately with the opening recap turned off.

Tracking starts off for new meetings. A continuation with eligible history can carry forward a previous selection. Review the selected sources before saving. Meetings created before these controls were introduced retain their existing source and opt-out settings.

**Jira progress** checks confirmed links in the same Echooo project, Jira site and Jira project. It collapses on small screens and as the discussion starts. Select the progress bar to view tickets.

- Select the changed count to see only changed tickets. Toggle **Changes only** to switch back to the full list. Each ticket counts once, even when its status, assignee and due date all changed.
- The comparison uses the last confirmed values from the most recent selected meeting that linked each ticket. Missing snapshots or unavailable fields limit the comparison. Echooo flags these gaps and compares only fields available on both sides.
- The host sees overdue work first, followed by work due today. Deadlines use the host device’s local date. Completion follows Jira’s status category. Unknown or inaccessible tickets are listed separately and never counted as overdue.
- Select a ticket key or source meeting to open it in a new tab. Use the refresh icon to check again. While the meeting page is visible, Echooo checks about every five minutes. These checks never change a Jira ticket or close a meeting action.

The progress panel is private to the host. Echooo keeps it out of the automatic meeting chat recap. When the opening recap offers playback, choose **Read to meeting** or **Play on this device** and select **Jira progress · counts only** to hear the previewed totals and discussion suggestion. Echooo checks the counts again before reading. If they change, review the refreshed totals first.

## Follow a ticket through the discussion

With a live language model configured, Echooo compares saved speech and text notes with open tickets linked to the current meeting or its selected sources. It checks up to 60 recent links in the bound Jira project. It uses the ticket key, title, status, assignee and due date for context. Private chat, ticket descriptions and Jira comment history stay out of the matching prompt.

**During the meeting**, a private **Jira follow-up** appears in **Transcript** when the discussion points to a ticket and leaves a question open. On mobile, tap the follow-up count beside the transcript tabs.

- **Evidence** opens the original passage. **Copy question** copies the question for you to ask. Echooo never asks it aloud or posts it to the chat automatically.
- **Asked** and **More actions (…) → Dismiss** retire the live prompt for that ticket. A separate comment can still be suggested after the meeting.
- **More actions (…) → Not this ticket** asks you to confirm the mismatch. This excludes that ticket from further prompts and comment suggestions for this meeting.

**After the meeting**, open **Summary → Jira review**. Choose **Review comment**, check the excerpt and edit the comment. **Post comment** publishes the displayed text with the ticket's normal visibility. The workflow status and other fields stay unchanged. **Dismiss** skips the suggestion. A confirmed comment links the ticket to this meeting for future progress checks.

Close the review to see your edits in the queue as a **Comment draft**. With browser session storage enabled, edits survive a refresh in the same tab. Signing out clears these drafts. If the suggestion changes, compare your draft with the latest version before confirming. If the ticket is temporarily unavailable, use **Try again** once Jira is reachable.

If delivery is uncertain, choose **Check delivery**. Open the ticket to verify the original comment in Jira. After a complete check finds no receipt and you confirm the comment is missing, **Prepare again** returns to review or **Stop tracking** closes the pending delivery. Echooo checks for late receipts again before another submission. It never automatically resends a comment. Posting requires permission to comment on that issue.

## Recover a submission

If Jira finds new matches during confirmation, review the refreshed choices. A connection failure before submission lets you refresh the draft or keep the action locally. Refreshing preserves edits for the same new ticket or an unchanged existing ticket. If you switch tickets, review the new ticket's fields before confirming.

If delivery is unconfirmed, the action stays in review. Select **Check delivery** to look for the approved change, or enter a ticket key and choose **Verify key**. Jira search can lag. Only after checking Jira yourself and confirming the change is missing should you choose **Prepare again** or **Keep in Echooo**. Preparing a draft requires a separate confirmation before another write.

See [Atlassian OAuth setup](https://developer.atlassian.com/cloud/jira/platform/oauth-2-3lo-apps/) and [Jira Cloud issue operations](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/) for provider settings and permissions.
