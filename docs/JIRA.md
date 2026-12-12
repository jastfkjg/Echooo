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

Select **Review Jira draft** on an action item in **Transcript** or **Summary**, or use the review shortcut on **Meetings**. The review panel shows the destination and meeting excerpt.

- **Create in Jira** confirms the action and creates a ticket. Review possible matches first. Use **Edit fields** to choose a Jira assignee and a calendar date when a name or relative deadline needs clarification.
- **Select ticket** previews an existing issue. You can also enter a ticket key. **Link ticket** leaves Jira unchanged. To change the title, assignee or due date, choose **Edit fields**, preview the differences and select **Update in Jira**.
- **Keep in Echooo** saves the meeting action locally, even when Jira is unavailable. To revisit it, open **Summary → Details → Review Jira draft**.

Select the linked ticket key to open Jira in a new tab. The assignee and due date shown after saving reflect Jira at confirmation time. If Echooo cannot read back the details, the link still works.

## Track progress at the next meeting

Use **Continue meeting** or select previous meetings for the opening recap. In the active meeting, **Jira progress** automatically checks tickets created, linked or updated in those meetings. Only confirmed links in the same Echooo project, Jira site and Jira project qualify. Choosing no previous meetings turns this off. A continuation without an explicit source selection uses earlier meetings in the series.

- Each ticket counts once. Expand the list to compare its current status, assignee and due date with the last confirmed values from the most recent selected meeting that linked it. A missing confirmation snapshot leaves the comparison blank.
- The host sees overdue work first, followed by work due today. Deadlines use the host device’s local date. Completion follows Jira’s status category. Unknown or inaccessible tickets are listed separately and never counted as overdue.
- Select a ticket key or source meeting to open it in a new tab. Use the refresh icon to check again. While the meeting page is visible, Echooo checks about every five minutes. These checks never change a Jira ticket or close a meeting action.

The progress panel is private to the host. Echooo keeps it out of the automatic meeting chat recap. When the opening recap offers playback, choose **Read to meeting** or **Play on this device** and select **Jira progress · counts only** to hear the previewed totals and discussion suggestion. Echooo checks the counts again before reading. If they change, review the refreshed totals first.

## Follow a ticket through the discussion

With a live language model configured, Echooo compares saved speech and text notes with open tickets linked to the current meeting or its selected sources. It checks up to 60 recent links in the bound Jira project. It uses the ticket key, title, status, assignee and due date for context. Private chat, ticket descriptions and Jira comment history stay out of the matching prompt.

**During the meeting**, a private **Jira follow-up** appears in **Transcript** when the discussion points to a specific ticket and leaves an important question open. Select **View evidence** to inspect the original passage, **Copy question** to ask it yourself, or **Dismiss** to stop suggestions for that ticket for the rest of this meeting. Echooo does not speak the question or send it to meeting chat. New discussion can retire an unanswered suggestion.

**After the meeting**, open **Summary → Jira updates**. Echooo reviews the discussion again, including later corrections, for progress worth recording. Dismissing a live question does not dismiss a separate comment suggestion. Choose **Review update**, check the meeting excerpt and edit the comment. **Post comment** publishes the displayed text to Jira with the ticket's normal visibility. It leaves the workflow status and other fields unchanged. **Dismiss** skips the suggestion. A confirmed comment links the ticket to this meeting for future progress checks.

Echooo checks the ticket and meeting evidence again before submitting. If the result is uncertain, choose **Check delivery** to look for the original comment receipt. Echooo never automatically resends a comment. If the receipt remains unavailable, open the ticket to check Jira directly. Posting requires permission to comment on that issue.

## Recover a submission

If Jira finds new matches during confirmation, review the refreshed choices. A connection failure before submission lets you refresh the draft or keep the action locally. Refreshing preserves edits for the same new ticket or an unchanged existing ticket. If you switch tickets, review the new ticket's fields before confirming.

If delivery is unconfirmed, the action stays in review. Select **Check delivery** to look for the approved change, or enter a ticket key and choose **Verify key**. Jira search can lag. Only after checking Jira yourself and confirming the change is missing should you choose **Prepare again** or **Keep in Echooo**. Preparing a draft requires a separate confirmation before another write.

See [Atlassian OAuth setup](https://developer.atlassian.com/cloud/jira/platform/oauth-2-3lo-apps/) and [Jira Cloud issue operations](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/) for provider settings and permissions.
