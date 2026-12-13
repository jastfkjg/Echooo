import {mountMeetingSplit} from './meeting-split.js';
import {mountInlineActions} from './inline-actions.js?v=sidebar-1';
import {mountJiraFollowups} from './jira-followups.js?v=4';
import {mountActionReview} from './action-review.js?v=jira-ux-2';
import {showLibrary} from './meeting-library.js?v=jira-ux-2';
import {mountWaveform} from './meeting-waveform.js';
import {answerSources,answerTriggers,answerLink} from './answer-sources.js?v=4';
import {BrowserAnswerSpeech} from './browser-answer-speech.js?v=streaming-3';
import {mountSummaryItems} from './summary-items.js?v=jira-review-2';
import {findPreviousFollowups} from './meeting-series.js?v=jira-review-2';
import {mountFollowups} from './meeting-followups.js?v=jira-progress-4';
import {mountInterventions} from './meeting-interventions.js?v=sidebar-1';
import {editMeetingKnowledge, reviewMeetingUpdate, newProjectMeeting} from './meeting-project.js?v=jira-review-2';
import {TranscriptUpdates} from './meeting-live.js?v=live-transcript-1';
import {MeetingAudio} from './meeting-audio.js?v=browser-turns-1';
import {initials,meetingTime,groupTranscript, recordingContent, speakerName, speakerCount, transcriptMatches, searchParts, playingUtterance, minutesContent, transcriptRecords} from './meeting-transcript.js?v=meeting-layout-1';
const esc = (v='') => String(v).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export {meetingTime};
let current;
export function leaveMeeting(){current?.dispose();current=null;}

export async function showMeetings({api,shell,openDialog,field,navigate,toast,ownerId,isCurrent=()=>true},id){
  const continueMeeting=previous=>newProjectMeeting({api,openDialog,field,previous,onCreate:m=>navigate(`meetings/${m.id}`)});
  if(!id){
    const library=await showLibrary({api,shell,openDialog,field,navigate,isCurrent,continueMeeting,bindMenus});
    if(library)current=library;
    return;
  }
  let meeting=await api(`/meetings/${id}`);if(!isCurrent())return;
  let disposed=false,socket,audioInput,context,capture,starting=false,stopping=false,recordingRate=16000,pendingBuffers=[],captureFlushed=null;
  let selectedRecording=meeting.recordings.at(-1)?.id||'notes',captureRecording=null,selectedPassage=null,selectedView='full';
  let analysisTask=null,analysisMessage='',analysisError=false,analysisRecording=null;
  let searchOpen=false,searchQuery='',searchIndex=-1,searchIds=[],playingId=null,followedId=null,searchTimer;
  let playbackRecords=[],activePanel='transcript',unread=0,partialSpeaker='Listening',refreshing=false;
  let minuteSources=[];
  const liveUpdates=new TranscriptUpdates();
  let liveDraft=null,feedConnected=false,refreshAgain=false;
  let eventFeed;
  const panelScroll={transcript:0,summary:0};
  let sourceReturn=null,answerReturn=null,activeAnswer=null,captureAnchor=null;
  let botBusy=false,projectUpdatesBusy=false,projectUpdateError='';
  const botActive=()=>!!meeting.connector?.bot&&!['ended','fatal_error','data_deleted','not_created'].includes(meeting.connector.bot.state);
  const base=`/meetings/${id}`,$=s=>document.querySelector(s);
  const recordingLabel=rid=>rid==='notes'?'Meeting notes':`Recording ${meeting.recordings.findIndex(r=>r.id===rid)+1}`;
  const scope=rid=>`?recording_id=${encodeURIComponent(rid)}`;
  const textOf=u=>u.content.replace(/\s+/g,' ').trim();
  shell(`<header class="meeting-top" data-nav-slot>
    <a class="meeting-back" href="#meetings"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 12H4m7-7-7 7 7 7"/></svg><span>Meetings</span></a>
    <span id="meeting-context"><span>Recording</span><time></time></span>
    <button class="btn" id="continue-meeting" hidden>Continue meeting</button>
    <button class="btn" id="review-meeting" hidden></button>
    <details class="meeting-menu meeting-assistant">
      <summary title="Assistant settings" aria-label="Assistant settings"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7h3m6 0h9M3 17h9m6 0h3M12 7a3 3 0 1 1-6 0 3 3 0 1 1 6 0M18 17a3 3 0 1 1-6 0 3 3 0 1 1 6 0"/></svg></summary>
      <div class="meeting-menu-items">
        <div id="bot-agent-controls" hidden>
          <label><input type="checkbox" id="bot-chat-enabled" role="switch"> Chat replies</label>
          <label><input type="checkbox" id="bot-voice-enabled" role="switch"> Answer when called</label>
        </div>
        <div id="recording-answer-controls">
          <label><input type="checkbox" role="switch" id="recording-answer-enabled" checked> Answer when called</label>
          <p class="muted">Say “Echooo” followed by your question.</p>
        </div>
        <a href="#settings" target="_blank" rel="noopener">Voice settings ↗</a>
      </div>
    </details>
    <div class="meeting-controls" aria-label="Choose how to record">
      <section class="meeting-capture" aria-label="Record audio">
        <div class="meeting-session-bar">
          <button class="btn primary" id="meeting-record" aria-haspopup="dialog" aria-controls="meeting-recording-dialog"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3m-3 0h6"/></svg><span>Start recording</span></button>
        </div>
        <dialog id="meeting-recording-dialog" class="meeting-recording-dialog" aria-labelledby="meeting-recording-title">
          <div class="dialog-head">
            <h2 id="meeting-recording-title">Choose audio source</h2>
            <button class="btn" id="close-meeting-recording">Cancel</button>
          </div>
          <div class="meeting-audio-choices">
            <label class="check"><input type="checkbox" id="single-speaker">Only one person will speak</label>
            <button class="btn meeting-audio-choice" data-record-source="microphone" autofocus><strong>Microphone only</strong><span>Record your voice or an in-person meeting.</span></button>
            <button class="btn meeting-audio-choice" data-record-source="tab"><strong>Tab + microphone</strong><span>Choose a Chrome tab and enable “Share tab audio”.</span></button>
          </div>
        </dialog>
      </section>
      <section class="meeting-bot" aria-label="Online meeting">
        <div class="meeting-method-actions">
          <button class="btn" id="bot-join"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v16M4 12h16"/></svg>Invite Echooo</button>
          <button class="btn" id="bot-leave" aria-label="Leave meeting" hidden><span>Leave<span class="leave-suffix"> meeting</span></span></button>
          <div id="bot-issue" class="meeting-connection-issue" hidden>
            <button class="meeting-icon-button" id="bot-issue-toggle" aria-label="Connection warning" aria-describedby="bot-error" aria-expanded="false"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m10.3 4.9-8 14A2 2 0 0 0 4 22h16a2 2 0 0 0 1.7-3.1l-8-14a2 2 0 0 0-3.4 0Z" transform="translate(0 -2)"/><path d="M12 8v5m0 3h.01"/></svg></button>
            <p id="bot-error" class="meeting-connection-popover" popover="auto" role="tooltip"></p>
          </div>
        </div>
      </section>
    </div>
    <details class="meeting-menu">
      <summary aria-label="More meeting options">…</summary>
      <div class="meeting-menu-items">
        <button id="continue-from-menu" hidden>Continue meeting</button>
        <button id="project-tools">Prepare project updates</button>
        <button id="summary-extract">Check for findings</button>
        <button class="meeting-text-button" id="find-previous-followups" aria-haspopup="dialog" hidden>Find previous follow-ups</button>
        <a id="previous-meeting-link" hidden>Open previous meeting</a>
        <button id="meeting-project" aria-haspopup="dialog">Choose project</button>
        <p id="meeting-knowledge-hint" class="muted" role="status" hidden></p>
        <a href="#meetings/${esc(id)}/debug" target="_blank" rel="noopener">Debug</a>
        <button id="meeting-end">End meeting</button>
      </div>
    </details>
  </header>
  <div class="meeting-title-row">
    <h1>${esc(meeting.title)}</h1>
  </div>
  <div class="meeting-meta">
    <span id="meeting-project-label" hidden></span>
    <time>${esc(new Date(meeting.created_at*1000).toLocaleString('en-US',{month:'short',day:'numeric',year:'numeric',hour:'numeric',minute:'2-digit'}))}</time>
    <span id="meeting-speakers" hidden></span>
  </div>
  <p id="capture-warning" class="meeting-warning" role="status"></p>
  <p id="bot-status" role="status" aria-live="polite" hidden></p>
  <button class="btn" id="bot-stop" hidden>Stop speaking</button>
  <button class="btn" id="recording-answer-stop" disabled hidden>Stop speaking</button>
  <section class="meeting-assistant-response">
    <div id="recording-answer-body">
      <p id="recording-answer-status" role="status" aria-live="polite" hidden></p>
      <div id="recording-answer-content" hidden>
        <p class="meeting-response-label">Latest response</p>
        <p id="recording-answer-text" class="meeting-agent-answer" hidden></p>
        <button class="meeting-text-button" id="recording-answer-sources" hidden>View answer & sources</button>
        <button class="meeting-text-button" id="recording-answer-expand" aria-expanded="false" aria-controls="recording-answer-text" hidden>Show more</button>
      </div>
    </div>
  </section>
  <section id="meeting-followups" class="meeting-followups" aria-label="Meeting follow-ups" hidden></section>
  <section id="jira-progress" class="jira-progress" aria-label="Jira progress from previous meetings" hidden></section>
  <dialog id="jira-questions" aria-label="Private Jira follow-ups">
    <button type="button" data-close-questions aria-label="Close follow-ups">×</button>
  </dialog>
  <div class="meeting-reader-toolbar">
    <div class="meeting-navigation">
      <div role="tablist" aria-label="Meeting content">
        <button id="tab-transcript" role="tab" aria-selected="true" aria-controls="panel-transcript" data-panel="transcript">Transcript</button>
        <button id="tab-summary" role="tab" aria-selected="false" aria-controls="panel-summary" tabindex="-1" data-panel="summary">Summary</button>
      </div>
      <div class="meeting-recording-tools">
        <button type="button" id="jira-question-count" aria-live="polite" aria-haspopup="dialog" aria-controls="jira-questions" hidden></button>
        <div class="meeting-live-controls">
          <span id="meeting-read-status" class="sr-only" role="status"></span>
          <button class="btn" id="meeting-latest" hidden>Back to live ↓</button>
          <label class="meeting-follow"><input type="checkbox" id="meeting-follow" checked> <span>Follow<span class="follow-suffix"> live</span></span></label>
        </div>
        <span id="single-recording" class="sr-only"></span>
        <label class="meeting-recording-select" for="recording-picker"><span class="sr-only">Selected recording</span><select id="recording-picker"></select></label>
        <button class="meeting-search-toggle" id="meeting-search-toggle" aria-label="Search transcript" title="Search transcript" aria-expanded="false" aria-controls="meeting-search"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4.5 4.5"/></svg><span>Search transcript</span></button>
        <div class="outcomes-heading" hidden>
          <span class="pending-total" data-pending-total hidden></span>
          <button class="btn" type="button" data-filter aria-controls="summary-items" aria-pressed="false">Needs review</button>
        </div>
        <details class="meeting-menu" id="recording-menu">
          <summary aria-label="Transcript and recording options">…</summary>
          <div class="meeting-menu-items">
            <button id="meeting-activity" aria-haspopup="dialog" aria-controls="meeting-activity-dialog">Messages & activity</button>
            <button id="meeting-text">Add text note</button>
            <button id="meeting-reprocess">Reprocess full recording</button>
            <div id="recording-options"></div>
          </div>
        </details>
      </div>
    </div>
    <div class="meeting-processing">
      <div class="meeting-health">
        <p id="capture-status" role="status" class="sr-only"></p>
        <p id="transcription-status" role="status"></p>
      </div>
      <button class="meeting-text-button" id="meeting-repair">Retry repair</button>
    </div>
    <div class="meeting-search" id="meeting-search" hidden>
      <label class="sr-only" for="transcript-search">Search transcript</label>
      <div class="meeting-search-controls">
        <input type="search" id="transcript-search" maxlength="200" placeholder="Search this conversation" autocomplete="off" aria-describedby="transcript-search-status">
        <button class="btn subtle" id="search-prev" aria-label="Previous matching passage" disabled>↑</button>
        <button class="btn subtle" id="search-next" aria-label="Next matching passage" disabled>↓</button>
        <button class="btn subtle" id="search-clear" disabled>Clear</button>
        <button class="btn subtle" id="search-close" aria-label="Close search" title="Close search">×</button>
      </div>
      <p id="transcript-search-status" role="status" aria-live="polite"></p>
    </div>
  </div>
  <section id="panel-transcript" role="tabpanel" aria-labelledby="tab-transcript" class="meeting-transcript-section">
    <button id="return-to-answer" class="btn" hidden>← Back to answer</button>
    <h2 id="transcript-heading" class="sr-only" tabindex="-1">Conversation</h2>
    <div class="meeting-feed" aria-label="Conversation transcript">
      <div id="meeting-transcript"></div>
      <article id="meeting-draft" class="meeting-paragraph meeting-draft" hidden>
        <div class="paragraph-meta">
          <span id="draft-speaker">Listening</span><span class="paragraph-time">Transcribing…</span>
        </div>
        <p id="meeting-partial" class="meeting-prose"></p>
      </article>
      <div id="meeting-live-anchor"></div>
    </div>
    <div class="meeting-splitter" role="separator" aria-orientation="vertical" tabindex="0"
      aria-label="Transcript width" aria-controls="meeting-transcript" aria-valuenow="60"
      title="Drag to resize · Double-click to reset"></div>
    <details class="meeting-agent-work" open>
      <summary>Actions and suggestions</summary>
      <section id="jira-live-followups" aria-label="Private Jira follow-ups" hidden></section>
      <section id="meeting-interventions" class="meeting-interventions" aria-label="Private suggested questions" hidden></section>
      <section id="meeting-inline-actions" aria-labelledby="inline-action-heading" hidden>
        <h2 id="inline-action-heading"><button type="button" class="meeting-suggestions-toggle" data-toggle-actions aria-expanded="true" aria-controls="inline-action-list">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg>Action items <span class="suggestion-count" data-action-count></span>
        </button><span data-review-count></span></h2>
        <div id="inline-action-list" data-items></div>
        <span class="sr-only" role="status" data-action-status></span>
      </section>
    </details>
  </section>
  <section id="panel-summary" role="tabpanel" aria-labelledby="tab-summary" hidden>
    <div class="meeting-minutes-reader">
      <div id="jira-review-error" class="jf-error" role="status" hidden>Could not load Jira actions. <button type="button" class="meeting-text-button">Try again</button></div>
      <section id="jira-summary-followups" aria-label="Jira review for all recordings" tabindex="-1" hidden></section>
      <section id="summary-items" aria-label="Meeting results" hidden>
        <h2 class="sr-only">Meeting outcomes</h2>
        <p class="sr-only" role="status"></p>
        <p class="meeting-warning" role="alert"></p>
        <div data-groups></div>
      </section>
      <details class="summary-overview" open>
        <summary>Overview</summary>
        <div class="meeting-section-heading summary-heading">
          <div class="actions">
            <button class="btn" id="meeting-analyze">Generate summary</button>
            <details class="meeting-menu" id="summary-menu" hidden>
              <summary aria-label="Summary options">…</summary>
              <div class="meeting-menu-items">
                <button id="meeting-regenerate">Regenerate summary</button>
              </div>
            </details>
          </div>
        </div>
        <p class="meeting-summary-coverage" id="meeting-summary-coverage"></p>
        <p id="meeting-summary-status" class="meeting-summary-status" role="status"></p>
        <div id="meeting-minutes"></div>
      </details>
      <div id="meeting-discussion"></div>
      <section id="meeting-project-updates" class="meeting-project-updates" hidden>
        <div class="meeting-section-heading">
          <h2>Project updates</h2>
          <button class="btn" id="prepare-project-updates">Prepare updates</button>
        </div>
        <p class="muted">Review before saving to the project.</p>
        <p id="project-updates-status" role="status"></p>
        <div id="project-update-list"></div>
      </section>
    </div>
  </section>
  <dialog id="meeting-activity-dialog" class="meeting-activity-dialog" aria-labelledby="meeting-activity-title">
    <div class="dialog-head">
      <div>
        <h2 id="meeting-activity-title">Messages & activity</h2>
      </div>
      <button class="btn" id="close-meeting-activity" autofocus aria-label="Close messages and activity">Close</button>
    </div>
    <div class="meeting-activity-body">
      <details class="inline-help">
        <summary>Meeting help</summary>
        <p id="bot-help" class="muted"></p>
      </details>
      <details id="meeting-audio-help" class="meeting-audio-help">
        <summary>Recording tips</summary>
        <p class="muted">For online meetings or videos, open the meeting or video in a Chrome tab before starting. Your microphone records your voice.</p>
      </details>
      <p class="meeting-activity-privacy">Private replies stay here and out of meeting notes.</p>
      <section id="bot-agent-history" class="meeting-agent-history">
        <h3>Recent exchanges</h3><ol id="bot-agent-events"></ol>
      </section>
      <p id="meeting-activity-empty" class="meeting-placeholder">No messages yet.</p>
    </div>
  </dialog>
  <dialog id="meeting-answer-dialog" class="meeting-source-dialog" aria-labelledby="meeting-answer-title">
    <div class="dialog-head">
      <h2 id="meeting-answer-title">Direct answer</h2>
      <button class="btn" id="close-meeting-answer">Close</button>
    </div>
    <div id="meeting-answer-detail"></div>
  </dialog>
  <dialog id="meeting-source-dialog" class="meeting-source-dialog" aria-labelledby="meeting-source-title">
    <div class="dialog-head">
      <h2 id="meeting-source-title">Supporting conversation</h2>
      <button class="btn" id="close-meeting-source" aria-label="Close source">Close</button>
    </div>
    <p id="meeting-source-point"></p>
    <div id="meeting-source-passages"></div>
  </dialog>
  <section class="meeting-player-wrap" aria-label="Recording player" hidden>
    <audio id="meeting-player" preload="metadata"></audio>
    <div class="playback-strip">
      <button id="play-toggle" aria-label="Play recording" aria-describedby="meeting-player-label"><svg viewBox="0 0 20 20" aria-hidden="true"><path class="play-symbol" d="M5 3.5 16 10 5 16.5z"/><path class="pause-symbol" d="M5 4h3.5v12H5zm6.5 0H15v12h-3.5z"/></svg></button>
      <strong class="playback-clock" id="play-elapsed">0:00</strong>
      <div class="playback-seek">
        <svg aria-hidden="true" preserveAspectRatio="none"><path/><path/></svg>
        <input type="range" id="play-position" min="0" max="0" step="0.1" value="0" aria-label="Recording position">
      </div>
      <span class="playback-clock" id="play-duration">0:00</span>
      <div class="playback-tools">
        <button id="play-back" aria-label="Back 10 seconds">−10s</button>
        <button id="play-forward" aria-label="Forward 10 seconds">+10s</button>
        <select id="play-speed" aria-label="Playback speed"><option value="0.75">0.75×</option><option value="1" selected>1×</option><option value="1.25">1.25×</option><option value="1.5">1.5×</option><option value="2">2×</option></select>
        <details class="meeting-menu playback-menu">
          <summary aria-label="Playback options" title="Playback options">⋯</summary>
          <div class="meeting-menu-items">
            <strong id="meeting-player-label"></strong>
            <label class="meeting-follow"><input type="checkbox" id="follow-playback"> Follow playback</label>
            <label>Volume <input type="range" id="play-volume" min="0" max="1" step="0.05" value="1"></label>
          </div>
        </details>
      </div>
    </div>
    <p id="meeting-playback" role="status" hidden></p>
  </section>`,'Meetings');
  const waveform=mountWaveform($('.playback-seek'),api);
  const agentWork=$('.meeting-agent-work');
  const disposeSplit=mountMeetingSplit($('#panel-transcript'));
  const liveJira=$('#jira-live-followups'), summaryJira=$('#jira-summary-followups');
  let jiraCount=0;
  const jiraFollowups=mountJiraFollowups(liveJira,summaryJira,{
    api,base,ownerId,showSource,toast,refresh,recordingLabel,
    mobile:$('#jira-questions'),trigger:$('#jira-question-count'),
    reviewGroup:(...args)=>reviewGroup(...args),
    onCount(count){jiraCount=count;updateActions();}
  });
  const dock=$('.meeting-player-wrap'),workspace=$('.workspace');
  const connectionIssue=$('#bot-issue'),connectionToggle=$('#bot-issue-toggle'),connectionPopover=$('#bot-error');
  let connectionPinned=false;
  const showConnectionIssue=()=>{
    if(connectionIssue.hidden)return;
    connectionPopover.showPopover();
    const rect=connectionToggle.getBoundingClientRect(),width=connectionPopover.offsetWidth;
    connectionPopover.style.left=`${Math.max(16,Math.min(rect.right-width,innerWidth-width-16))}px`;
    connectionPopover.style.top=`${rect.bottom}px`;
    connectionToggle.setAttribute('aria-expanded','true');
  };
  const hideConnectionIssue=()=>{connectionPopover.hidePopover();connectionToggle.setAttribute('aria-expanded','false');};
  connectionIssue.onmouseenter=showConnectionIssue;
  connectionIssue.onmouseleave=()=>{if(!connectionPinned&&!connectionIssue.contains(document.activeElement))hideConnectionIssue();};
  connectionToggle.onfocus=showConnectionIssue;
  connectionToggle.onclick=()=>{connectionPinned=!connectionPinned;if(connectionPinned)showConnectionIssue();else hideConnectionIssue();};
  connectionIssue.onfocusout=()=>{connectionPinned=false;hideConnectionIssue();};
  connectionPopover.ontoggle=()=>{if(!connectionPopover.matches(':popover-open')){connectionPinned=false;connectionToggle.setAttribute('aria-expanded','false');}};
  const browserSpeech=new BrowserAnswerSpeech({
    getContext:()=>context,getCaptureAnchor:()=>captureAnchor,
    beforePlay:()=>{followupsPanel.stop();interventionsPanel.stopLocalSpeech();},
    error:message=>{if(!disposed){$('#recording-answer-status').hidden=false;$('#recording-answer-status').textContent=message;}},
    status:packet=>{
      if(disposed)return;
      if(packet.response){const button=$('#recording-answer-sources');button.dataset.answerId=packet.id;button.hidden=true;button.onclick=()=>openAnswer(packet.id);}
      const labels={thinking:'Thinking…',searching:'Checking earlier discussion…',sending:'Preparing playback…',speaking:'Speaking · recording continues',paused:'Listening to interruption…',spoken:'Reply finished',interrupted:'Reply stopped',error:'Reply failed'};
      $('#recording-answer-status').hidden=false;
      $('#recording-answer-status').textContent=packet.error||labels[packet.status]||packet.status;
      if(packet.response!==undefined){
        const text=$('#recording-answer-text');
        if(text.textContent!==packet.response){text.classList.remove('expanded');$('#recording-answer-expand').setAttribute('aria-expanded','false');$('#recording-answer-expand').textContent='Show more';}
        text.textContent=packet.response;text.hidden=!packet.response;
        $('#recording-answer-content').hidden=!packet.response;
        requestAnimationFrame(()=>{$('#recording-answer-expand').hidden=text.scrollHeight<=text.clientHeight&&!text.classList.contains('expanded');});
      }
      $('#recording-answer-stop').disabled=!['thinking','searching','sending','speaking','paused'].includes(packet.status);
      $('#recording-answer-stop').hidden=$('#recording-answer-stop').disabled;
      refresh().catch(()=>{});
    },
  });
  if(!browserSpeech.available){$('#recording-answer-enabled').checked=false;$('#recording-answer-enabled').disabled=true;}
  function openFinding(fid){
    const f=meeting.findings?.find(item=>item.id===fid);
    if(f?.evidence?.[0])selectRecording(f.evidence[0].recording_id||'notes');
    setPanel('summary');
    findingsPanel.reveal(fid);
  }
  const interventionsPanel=mountInterventions($('#meeting-interventions'),{api,base,refresh,openDialog,showSource,bindMenus,
    openFinding,
    getLocalRecording:()=>!disposed&&!stopping&&capture&&context?.state==='running'&&socket?.readyState===WebSocket.OPEN?captureRecording:null,
    onLocalSpeech:active=>{if(active)followupsPanel.stop();return browserSpeech.guard(active);},
    });
  const followupsPanel=mountFollowups($('#meeting-followups'),{api,base,openDialog,field,refresh,toast,
    progressRoot:$('#jira-progress'),
    localRecording:()=>!!captureRecording && socket?.readyState===WebSocket.OPEN && !stopping && !botActive(),
    guardLocal:async active=>{
      if(active)interventionsPanel.stopLocalSpeech();
      if(socket?.readyState===WebSocket.OPEN)await browserSpeech.guard(active);
    }});
  $('#find-previous-followups').onclick=()=>{
    $('#find-previous-followups').closest('details').open=false;
    findPreviousFollowups({api,openDialog,meeting,onSave:async()=>{
      await refresh();
      if(!disposed)toast('Opening recap saved.');
    }});
  };
  $('#project-tools').onclick=e=>{e.currentTarget.closest('details').open=false;$('#prepare-project-updates').click();};
  $('#summary-extract').onclick=async e=>{
    const b=e.currentTarget;b.closest('details').open=false;b.disabled=true;
    try{await api(base+'/findings/extract','POST');await refresh();}catch(err){toast(err.message);}finally{b.disabled=false;}
  };
  $('#continue-meeting').onclick=()=>continueMeeting({...meeting,project_name:meeting.knowledge.project_name});
  let enterReview=false;
  function openJiraReview(){
    sourceReturn=null;
    selectMeetingTab('summary');
    if(summaryJira.hidden)return;
    summaryJira.focus({preventScroll:true});
    summaryJira.scrollIntoView({block:'start'});
    if(jiraCount===1)summaryJira.querySelector('[data-jf="review"],[data-jf="verify_actions"],[data-jf="actions"]')?.click();
  }
  const sheet=mountActionReview({api,returnToItem:true,
    focusFallback:(_mid,fid)=>{
      if(activePanel!=='summary')return inlineActions.focusTarget(fid)||$('#tab-transcript');
      const button=summaryJira.querySelector(`[data-jf-action-id="${CSS.escape(fid)}"] button`);
      return button||findingsPanel.focusTarget(fid)||summaryJira;
    },
    onDraft(){if(!disposed){inlineActions.invalidate();inlineActions.update(meeting);}},
    onChange(_mid,_n,change){
      if(disposed)return;
      findingsPanel.clearFilter();inlineActions.apply(change);inlineActions.invalidate();
      refresh().catch(e=>toast(e.message));
    }});
  const openDraft=(fid,button,reopen=false)=>sheet.open(id,meeting.title,button,fid,reopen);
  const reviewGroup=(ids,from,preferred,check)=>sheet.open(id,meeting.title,from,preferred,false,ids,check);
  function updateActions(){
    const ended=meeting.status==='ended';
    const quick=$('#review-meeting');
    quick.hidden=!ended||activePanel!=='transcript'||!jiraCount;
    quick.textContent='Jira review · '+jiraCount;
    quick.onclick=openJiraReview;
    $('#continue-meeting').hidden=!ended||!meeting.knowledge?.project_id||!quick.hidden;
    $('#continue-from-menu').hidden=!ended||!meeting.knowledge?.project_id||quick.hidden;
  }
  $('#continue-from-menu').onclick=e=>{e.currentTarget.closest('details').open=false;$('#continue-meeting').click();};
  const findingsPanel=mountSummaryItems($('#summary-items'),{api,base,controls:$('.outcomes-heading'),getMeeting:()=>meeting,getScope:()=>selectedRecording,refresh,openDraft,reviewGroup,
    openSource:(f,uid)=>{
      sourceReturn={scroll:window.scrollY,recording:selectedRecording,fid:f.id};
      jumpToPassage(uid);
    }});
  const reviewError=$('#jira-review-error');
  const inlineActions=mountInlineActions($('#meeting-inline-actions'),{api,base,getPanel:()=>activePanel,openDraft,openFinding,openSource:uid=>jumpToPassage(uid),
    onError(){
      enterReview=false;
      reviewError.hidden=!meeting.followups?.jira_review_scope;
    },
    onRows:(rows,loaded=true)=>{
      reviewError.hidden=true;
      findingsPanel.setActions(rows);
      jiraFollowups.setActions(rows);
      if(loaded&&enterReview){enterReview=false;openJiraReview();}
    }});
  reviewError.querySelector('button').onclick=async e=>{
    const button=e.currentTarget;
    button.disabled=true;
    try{inlineActions.invalidate();await inlineActions.update(meeting);}
    finally{button.disabled=false;}
  };
  // Outside the animated workspace, so fixed controls remain viewport-relative.
  $('.main').append(dock);bindMenus(dock);workspace.classList.add('meeting-workspace');
  document.documentElement.classList.add('meeting-open');
  const status=message=>{if(!disposed)$('#capture-status').textContent=message;};
  const warning=message=>{if(!disposed){$('#capture-warning').textContent=message;}};
  const highlighted=text=>searchParts(text,searchQuery).map(p=>p.match?`<mark>${esc(p.text)}</mark>`:esc(p.text)).join('');
  const speakerColors=new Map();
  function colorFor(speaker){
    if(!speakerColors.has(speaker))speakerColors.set(speaker,[0,2,3,1,4,5][speakerColors.size%6]);
    return speakerColors.get(speaker);
  }
  const phraseHTML=(u,view)=>`<span role="button" tabindex="0" class="meeting-phrase" id="${view}-${u.id}" data-select="${u.id}" data-view="${view}" aria-label="${esc(`${meetingTime(u.start_ms)}: ${textOf(u)}`)}">${view==='full'?highlighted(textOf(u)):esc(textOf(u))}</span>`;
  const actionsHTML=u=>u?.assistant?`<span>Spoken reply${u.timing_estimated?' · Time estimated':''}. Original reply text; outbound speech may not be in the recording.</span><button class="meeting-text-button" data-clear>Close</button>`:u?`<span>${meetingTime(u.start_ms)}</span>${u.recording_id?`<button class="meeting-text-button" data-play="${u.id}">Play original</button>`:''}<button class="meeting-text-button" data-edit="${u.id}">Edit text / speaker</button><button class="meeting-text-button" data-clear>Close</button>`:'';
  function timelineStamp(record){
    const time=record.recording_id?meetingTime(record.start_ms):'Note';
    if(!record.recording_id||record.assistant)return `<span class="paragraph-time">${record.timing_estimated?'~':''}${time}</span>`;
    return `<button class="paragraph-time" data-play="${esc(record.id)}" aria-label="Play original at ${time}">${time}</button>`;
  }
  function groupHTML(g,view){
    const first=g.records[0],selected=selectedView===view?g.records.find(u=>u.id===selectedPassage):null;
    return `<article class="meeting-paragraph timeline-row" data-group="${esc(first.id)}" data-speaker-color="${first.assistant?'assistant':colorFor(g.speaker)}">
      <span class="speaker-avatar" aria-hidden="true">${esc(initials(g.speaker))}</span>
      <div class="timeline-content"><div class="paragraph-meta"><span class="paragraph-speaker">${esc(g.speaker)}</span><span class="timeline-stamp">${timelineStamp(first)}</span>${first.assistant?'<span>Spoken reply</span>':''}</div>
      <p class="meeting-prose">${g.records.map(u=>phraseHTML(u,view)).join(' ')}</p>
      ${first.assistant&&first.has_sources?`<button class="meeting-text-button meeting-answer-source-link" data-open-answer="${esc(first.event_id)}" aria-haspopup="dialog">View answer & sources</button>`:''}
      <div class="meeting-passage-actions" ${selected?'':'hidden'}>${actionsHTML(selected)}</div></div></article>`;
  }
  function setHTML(node,html){if(node._html!==html){node.innerHTML=html;node._html=html;}}
  const hiddenEchoTargets=new Map();
  function renderTranscript(records){
    const root=$('#meeting-transcript'),groups=groupTranscript(records),wanted=new Set(groups.map(g=>g.records[0].id));
    const recording=meeting.recordings.find(r=>r.id===selectedRecording);
    const count=speakerCount(groups,recording?.transcription?.single_speaker);
    $('#meeting-speakers').hidden=!count;
    $('#meeting-speakers').textContent=count;
    hiddenEchoTargets.clear();
    for(const g of groups)for(const echo of g.echoGroups||[])for(const u of echo.records)hiddenEchoTargets.set(u.id,g.records[0].id);
    root.querySelector('.meeting-placeholder')?.remove();
    const existing=new Map();
    for(const child of [...root.children]){
      if(wanted.has(child.dataset.group))existing.set(child.dataset.group,child);
      else child.remove();
    }
    groups.forEach((g,index)=>{
      let node=existing.get(g.records[0].id);
      if(!node){const template=document.createElement('template');template.innerHTML=groupHTML(g,'full');node=template.content.firstElementChild;}
      if(root.children[index]!==node)root.insertBefore(node,root.children[index]||null);
      const sourceButton=node.querySelector('.meeting-answer-source-link');
      if(g.records[0].assistant&&g.records[0].has_sources&&!sourceButton){
        const button=document.createElement('button');button.className='meeting-text-button meeting-answer-source-link';
        button.dataset.openAnswer=g.records[0].event_id;button.setAttribute('aria-haspopup','dialog');button.textContent='View answer & sources';
        node.querySelector('.meeting-passage-actions').before(button);
      }else if(sourceButton&&!g.records[0].has_sources)sourceButton.remove();
      setHTML(node.querySelector('.timeline-stamp'),timelineStamp(g.records[0]));
      const name=node.querySelector('.paragraph-speaker');if(name.textContent!==g.speaker){
        name.textContent=g.speaker;
        node.querySelector('.speaker-avatar').textContent=initials(g.speaker);
      }
      node.dataset.speakerColor=g.records[0].assistant?'assistant':colorFor(g.speaker);
      const body=node.querySelector('.meeting-prose'),ids=new Set(g.records.map(u=>u.id));
      for(const phrase of [...body.querySelectorAll('[data-select]')])if(!ids.has(phrase.dataset.select)){if(phrase.nextSibling?.nodeType===3)phrase.nextSibling.remove();phrase.remove();}
      for(const [index,u] of g.records.entries()){
        let phrase=document.getElementById(`full-${u.id}`);
        if(!phrase||!body.contains(phrase)){const template=document.createElement('template');template.innerHTML=phraseHTML(u,'full');phrase=template.content.firstElementChild;if(body.childNodes.length)body.append(' ');body.append(phrase);}
        const at=body.querySelectorAll('[data-select]')[index];if(at!==phrase){body.insertBefore(phrase,at);body.insertBefore(document.createTextNode(' '),at);}
        const html=highlighted(textOf(u));if(phrase.innerHTML!==html)phrase.innerHTML=html;
        phrase.classList.toggle('selected',u.id===selectedPassage&&selectedView==='full');
        phrase.classList.toggle('search-current',u.id===searchIds[searchIndex]);
        phrase.setAttribute('aria-pressed',String(u.id===selectedPassage&&selectedView==='full'));
        phrase.setAttribute('aria-label',`${meetingTime(u.start_ms)}: ${textOf(u)}`);
      }
      const selected=selectedView==='full'?g.records.find(u=>u.id===selectedPassage):null,actions=node.querySelector('.meeting-passage-actions');
      setHTML(actions,actionsHTML(selected));actions.hidden=!selected;

    });
    if(!groups.length)root.innerHTML=`<p class="meeting-placeholder">${meeting.recording||botActive()?'Waiting for speech…':meeting.recordings.length?'No speech transcribed.':'Your transcript will appear here when recording starts.'}</p>`;
  }
  function updateHealth(){
    const rec=meeting.recordings.find(r=>r.id===selectedRecording),state=rec?.transcription||{phase:'unverified'};
    const messages={connecting:'Connecting transcription…',live:'Transcribing',reconnecting:'Transcription reconnecting · audio is saving',verifying:'Repairing transcript…',complete:state.mode==='repair'?'Transcript gaps repaired':'Full recording processed',live_ready:'Transcript ready',error:'Audio saved · repair failed',interrupted:'Recording interrupted · existing transcript available',unverified:'Saved audio available'};
    $('#transcription-status').textContent=selectedRecording==='notes'?'Text notes':(state.phase==='error'&&state.message?state.message:messages[state.phase])||messages.unverified;
    $('#transcription-status').dataset.phase=state.phase;

    $('#meeting-repair').hidden=selectedRecording==='notes'||!!socket||!!meeting.recording||(!['error','interrupted'].includes(state.phase)&&state.summary_phase!=='error')||state.phase==='verifying'||(!meeting.transcription_available&&state.summary_phase!=='error');
    $('.meeting-processing').hidden=['live','live_ready','complete','unverified'].includes(state.phase)&&state.summary_phase!=='error'||selectedRecording==='notes'||!rec;
    $('#meeting-repair').hidden ||= state.submission_uncertain||(!state.mode&&!state.job_id&&state.summary_phase!=='error');
    $('#meeting-reprocess').hidden=!rec||selectedRecording==='notes'||!!socket||!!meeting.recording||state.phase==='verifying'||!meeting.transcription_available;
    $('#meeting-repair').textContent=state.summary_phase==='error'?'Retry summary':'Retry repair';
    $('#meeting-summary-coverage').textContent=state.summary_error||(state.phase==='verifying'?'Transcript repair in progress.':'');
    $('#meeting-summary-coverage').hidden=!$('#meeting-summary-coverage').textContent;
  }
  function setPanel(panel){
    if(panel!==activePanel){panelScroll[activePanel]=window.scrollY;activePanel=panel;}else return;
    for(const button of document.querySelectorAll('[data-panel]')){const active=button.dataset.panel===panel;button.setAttribute('aria-selected',String(active));button.tabIndex=active?0:-1;}
    for(const name of ['transcript','summary'])$(`#panel-${name}`).hidden=panel!==name;
    $('.outcomes-heading').hidden=panel!=='summary';
    $('.meeting-search').hidden=panel!=='transcript'||!searchOpen;
    $('#meeting-search-toggle').hidden=panel!=='transcript';
    $('#meeting-search-toggle').setAttribute('aria-expanded',String(panel==='transcript'&&searchOpen));
    $('.meeting-live-controls').hidden=panel!=='transcript'||!socket&&!meeting.recording;
    updateDockSpace();
    window.scrollTo({top:panelScroll[panel],behavior:'instant'});
    updateActions();
    inlineActions.update(meeting);
  }
  function liveChanged(){
    if(selectedRecording!==(captureRecording||(meeting.recording&&meeting.recordings.at(-1)?.id)))return;
    if($('#meeting-follow').checked&&activePanel==='transcript'){
      if(!$('#jira-questions').open&&!document.querySelector('.action-review-sheet[open]')&&!$('#meeting-recording-dialog').open&&!$('#meeting-activity-dialog').open&&!$('#meeting-source-dialog').open&&!$('#modal')?.open){$('#meeting-live-anchor').scrollIntoView({block:'end',behavior:'instant'});unread=0;}
    }else unread++;
    $('#meeting-latest').hidden=$('#meeting-follow').checked;
    $('#meeting-latest').textContent=unread?`${unread} new updates · Back to live ↓`:'Back to live ↓';
    $('#meeting-read-status').textContent=$('#meeting-follow').checked?'Following live':'Reading earlier conversation';
  }
  function showPartial(text,speaker){
    document.querySelectorAll('.meeting-inline-draft').forEach(node=>node.remove());
    partialSpeaker=speakerName(speaker||'Listening');
    const draft=$('#meeting-draft'),last=$('#meeting-transcript').lastElementChild;
    if(text&&last?.querySelector('.paragraph-speaker')?.textContent===partialSpeaker){
      let inline=last.querySelector('.meeting-inline-draft');if(!inline){inline=document.createElement('span');inline.className='meeting-inline-draft';last.querySelector('.meeting-prose').append(' ',inline);}inline.textContent=text;
      draft.hidden=true;
    }else{
      document.querySelector('.meeting-inline-draft')?.remove();
      draft.hidden=!text;$('#meeting-partial').textContent=text;$('#draft-speaker').textContent=partialSpeaker;
      draft.dataset.speakerColor=colorFor(partialSpeaker);
    }
    if(!text)document.querySelector('.meeting-inline-draft')?.remove();
  }
  function updateClock(){
    const rec=meeting.recordings.at(-1);
    if(meeting.recording)$('#meeting-context time').textContent=rec?.sample_rate?meetingTime(1000*rec.samples/rec.sample_rate):'';
  }
  function draw(){
    if(disposed)return;
    interventionsPanel.render(meeting);
    drawProject();
    drawBot();
    if(selectedRecording!=='notes'&&!meeting.recordings.some(r=>r.id===selectedRecording))selectedRecording=meeting.recordings.at(-1)?.id||'notes';
    findingsPanel.render(meeting);
    inlineActions.update(meeting);
    const {records}=recordingContent(meeting,selectedRecording);
    const {minutes,current:minutesCurrent}=minutesContent(meeting,selectedRecording);
    playbackRecords=records;
    const options=meeting.recordings.map((r,i)=>`<option value="${r.id}">Recording ${i+1} · ${meetingTime(r.samples/r.sample_rate*1000)}</option>`).join('')+(transcriptRecords(meeting).some(u=>!u.recording_id)||!meeting.recordings.length?'<option value="notes">Text notes</option>':'');
    setHTML($('#recording-picker'),options);$('#recording-picker').value=selectedRecording;$('#recording-picker').dispatchEvent(new Event('input'));
    updateHealth();$('.meeting-live-controls').hidden=activePanel!=='transcript'||!socket&&!meeting.recording;
    const completed=meeting.status==='ended',verified=meeting.recordings.find(r=>r.id===selectedRecording)?.transcription;
    followupsPanel.render(meeting);
    const previousLink=$('#previous-meeting-link'),previousId=meeting.followups?.previous_id;
    previousLink.hidden=!previousId;
    if(previousId)previousLink.href='#meetings/'+encodeURIComponent(previousId);
    $('#find-previous-followups').textContent=meeting.followups?.source_meeting_ids?.length||previousId?'Edit opening recap':'Choose previous meetings';
    $('#find-previous-followups').hidden=!meeting.followups?.can_edit_opening||starting||!!capture||botBusy||meeting.recording;

    const otherPage=meeting.recording&&!socket&&!botActive();
    const controlsHidden=(completed&&!botActive())||otherPage;
    $('#meeting-context').title=otherPage?'Recording on another page':'';
    $('#meeting-end').hidden=completed;$('#meeting-record').hidden=completed||botActive();
    $('.meeting-capture').hidden=completed||botActive()||otherPage;
    $('.meeting-bot').hidden=completed&&!botActive();
    $('.meeting-controls').hidden=controlsHidden;
    $('.meeting-assistant').hidden=controlsHidden;
    $('#bot-stop').hidden ||= completed;
    $('#recording-answer-controls').hidden=botActive();
    if(botActive()||completed||!socket)$('#recording-answer-stop').hidden=true;
    $('#recording-answer-body').hidden=botActive()||completed;
    if(workspace.classList.contains('meeting-ended')!==completed)agentWork.open=!completed;
    jiraFollowups.render(meeting);
    workspace.classList.toggle('meeting-ended',completed);
    workspace.classList.toggle('meeting-recording',meeting.recording);
    $('#meeting-context').hidden=!meeting.recording;
    updateClock();
    $('#meeting-project-label').textContent=meeting.knowledge?.project_name||'';
    $('#meeting-project-label').hidden=!meeting.knowledge?.project_name;
    updateActions();
    const summaryBusy=!!analysisTask&&analysisRecording===selectedRecording||verified?.summary_phase==='building';
    const summaryFailed=analysisError&&analysisRecording===selectedRecording||verified?.summary_phase==='error'||!!verified?.summary_error;
    $('#meeting-summary-status').textContent=analysisRecording===selectedRecording?analysisMessage:'';$('#meeting-summary-status').dataset.error=String(analysisError&&analysisRecording===selectedRecording);
    const overview=$('.summary-overview');
    const overviewScope=selectedRecording+':'+String($('#summary-items').hidden)+':'+!!minutes;
    if(overview.dataset.scope!==overviewScope){
      overview.dataset.scope=overviewScope;
      overview.open=!minutes||$('#summary-items').hidden;
    }
    if(summaryBusy||summaryFailed||(!minutesCurrent&&minutes))overview.open=true;
    const summaryAction=$('#meeting-analyze');
    summaryAction.textContent=summaryBusy?'Generating…':summaryFailed?'Retry':!minutes?'Generate summary':'Update summary';
    summaryAction.hidden=!!minutes&&minutesCurrent&&!summaryBusy&&!summaryFailed;
    summaryAction.disabled=!!analysisTask||summaryBusy||!records.length;
    $('#summary-menu').hidden=!minutes||!minutesCurrent||summaryBusy||summaryFailed;
    $('#summary-extract').disabled=['unavailable','queued','processing','retrying'].includes(meeting.finding_progress?.phase);
    $('#meeting-regenerate').disabled=!!analysisTask||summaryBusy||!records.length;
    if(minutes&&!minutesCurrent&&!summaryBusy&&!$('#meeting-summary-coverage').textContent){$('#meeting-summary-coverage').textContent='Transcript changed · update summary.';$('#meeting-summary-coverage').hidden=false;}
    minuteSources=[];
    const pointHTML=item=>{const index=minuteSources.push(item)-1;return `<li><button class="minute-point" data-minute-source="${index}" aria-haspopup="dialog">${esc(item.text)}${item.kind==='action'?`<span class="minute-action-meta">${esc([item.status==='requested'?'Requested':'Committed',speakerName(item.owner||'').replace('Unidentified speaker',''),item.deadline].filter(Boolean).join(' · '))}</span>`:''}</button></li>`;};
    setHTML($('#meeting-minutes'),minutes?`<p class="minutes-overview">${esc(minutes.content.overview)}</p>`:'');
    setHTML($('#meeting-discussion'),minutes&&(minutes.content.topics.length||minutes.content.outcomes.length)?`<details class="minutes-discussion"><summary>Discussion notes</summary>${minutes.content.topics.map(t=>`<section class="minutes-topic"><h3>${esc(t.title)}</h3><ul>${t.points.map(pointHTML).join('')}</ul></section>`).join('')}${minutes.content.outcomes.length?`<details class="minutes-highlights"><summary>Highlights</summary><ul>${minutes.content.outcomes.map(pointHTML).join('')}</ul></details>`:''}</details>`:'');
    updateSearchState(records);
    renderTranscript(records);
    if(liveDraft?.recording_id===selectedRecording)showPartial(liveDraft.text,liveDraft.speaker);else showPartial('');
    const picker=$('#recording-picker'),multiple=picker.options.length>1,rec=meeting.recordings.find(r=>r.id===selectedRecording);
    $('.meeting-recording-select').hidden=!multiple;$('#single-recording').hidden=multiple;
    $('#single-recording').textContent=rec?`${recordingLabel(rec.id)} · ${meetingTime(rec.samples/rec.sample_rate*1000)}`:'Text notes';
    $('#recording-menu').hidden=!rec&&completed;
    setHTML($('#recording-options'),rec?`<a href="/api${base}/recordings/${rec.id}/audio" download>Download audio</a><button class="danger" data-delete-recording="${rec.id}" ${socket||meeting.recording||analysisTask?'disabled':''}>Delete recording…</button>`:'');
    const liveRecording=meeting.recording&&selectedRecording===meeting.recordings.at(-1)?.id;
    $('#meeting-player-label').textContent=recordingLabel(selectedRecording);dock.hidden=selectedRecording==='notes'||!!socket||liveRecording;

    const playable=!dock.hidden;
    $('#play-speed').disabled=$('#follow-playback').disabled=!playable;

    $('#meeting-record').disabled=meeting.status==='ended'||!!meeting.recording&&!socket||starting||stopping||botActive()||botBusy;
    if($('#meeting-record').disabled)$('#meeting-recording-dialog').close();
    $('#meeting-record').setAttribute('aria-haspopup',socket?'false':'dialog');
    $('#meeting-record span').textContent=stopping?'Saving…':starting?'Connecting…':
      socket?'Stop recording':meeting.recordings.length?'New recording':'Start recording';
    $('#meeting-audio-help').hidden=completed||botActive();
    $('#meeting-end').disabled=meeting.status==='ended'||starting||!!socket||meeting.recording||!!analysisTask||botActive()||botBusy;$('#meeting-text').disabled=meeting.status==='ended';
    bindContent();
    syncPlayback(false);updateDockSpace();
  }
  function drawProject(){
    const k=meeting.knowledge||{},button=$('#meeting-project');
    button.textContent=k.project_name?`Project: ${k.project_name}`:'Choose project';
    const hint=$('#meeting-knowledge-hint');
    hint.textContent=k.project_id&&!k.shared_count?'No shareable project knowledge yet.':'';
    hint.hidden=!hint.textContent;
    $('#meeting-project-updates').hidden=!k.project_id||(!k.proposals?.length&&!projectUpdatesBusy&&!projectUpdateError);
    $('#project-tools').hidden=!k.project_id||meeting.status!=='ended';
    $('#prepare-project-updates').disabled=meeting.status!=='ended'||projectUpdatesBusy;
    $('#prepare-project-updates').textContent=projectUpdatesBusy?'Preparing…':'Prepare updates';
    const drafts=k.proposals||[];
    $('#project-updates-status').textContent=projectUpdateError||(meeting.status!=='ended'?'End the meeting to prepare project updates.':drafts.length?'':'No project updates prepared yet.');
    setHTML($('#project-update-list'),drafts.map(p=>`<article class="project-update"><p class="muted">${esc({pending:'Needs review',approved:'Saved',rejected:'Dismissed'}[p.status]||p.status)}${p.stale?' · Source changed':''}${p.target_title?' · Revises '+esc(p.target_title):''}</p><h3>${esc(p.title)}</h3><p>${esc(p.content)}</p>${p.status==='pending'?`<div class="actions"><button class="btn" data-review-update="${p.id}" ${p.stale?'disabled':''}>Review</button><button class="meeting-text-button" data-dismiss-update="${p.id}">Dismiss</button></div>`:''}</article>`).join(''));
    $('#project-update-list').querySelectorAll('[data-review-update]').forEach(b=>b.onclick=()=>reviewMeetingUpdate({api,openDialog,proposal:drafts.find(p=>p.id===b.dataset.reviewUpdate),onSave:refresh}).catch(e=>toast(e.message)));
    $('#project-update-list').querySelectorAll('[data-dismiss-update]').forEach(b=>b.onclick=async()=>{const p=drafts.find(p=>p.id===b.dataset.dismissUpdate);b.disabled=true;try{await api(`/proposals/${p.id}/review`,'POST',{decision:'reject',title:p.title,content:p.content});await refresh();}catch(e){toast(e.message);b.disabled=false;}});
  }

  function drawBot(){
    const connector=meeting.connector||{},bot=connector.bot,agent=connector.agent,active=botActive();
    const labels={creating:'Requesting entry…',unknown:'Confirming participant status…',ready:'Preparing to join…',joining:'Joining…',waiting_room:'Waiting for the host to admit Echooo AI',joined_not_recording:'In the meeting · waiting for audio',joined_recording:'In the meeting',joined_recording_paused:'In the meeting · recording paused',joined_recording_permission_denied:'In the meeting · recording permission needed',leaving:'Leaving…',post_processing:'Finishing…',ended:'Left the meeting',fatal_error:'Participant disconnected',not_created:'Could not join',data_deleted:'Participant session ended'};
    $('#bot-status').textContent=botBusy?'Sending request…':bot?.desired_state==='left'&&active?'Leaving · waiting for confirmation…':bot?`${bot.bot_name} · ${labels[bot.state]||'Updating status…'}${connector.audio_connected?' · audio connected':''}${agent?' · '+({listening:agent.deciding_turn?'Considering your follow-up…':agent.conversation_active?'Ready for your follow-up':'Listening',thinking:'Thinking…',searching:'Checking earlier discussion…',speaking:'Speaking…',paused:'Pausing to listen…',waiting:'Waiting'}[agent.phase]||agent.phase):''}`:'Join Zoom, Google Meet or Microsoft Teams as a separate participant.';
    $('#bot-status').hidden=!active&&!botBusy;
    $('#bot-help').textContent=!connector.configured?'The self-hosted meeting connector needs to be configured before joining.':active?`${bot?.platform==='zoom'?'Send Echooo a private message, address Echooo in meeting chat,':'Address Echooo in public meeting chat'} or say “Echooo, …”. ${agent?.conversation_active?`You can follow up without saying Echooo${agent.follow_up_seconds?` · ${agent.follow_up_seconds}s remaining`:""}.`:"After a spoken reply, follow up within 15 seconds without repeating Echooo. It uses conversation context to decide when to answer."} Say “stop” to stop or “that’s all” to end the conversation.`:'Echooo joins as an AI participant, records audio and answers when addressed. Tell participants before inviting it; the host may need to admit it.';
    const audioStale=active&&bot?.state==='joined_recording'&&(!connector.last_audio_at||Date.now()/1000-connector.last_audio_at>15);
    $('#bot-error').textContent=bot?.error||agent?.error||(agent&&!agent.voice_available?'Voice replies need server speech synthesis and live transcription. Meeting chat can still be used.':'')||(audioStale?'Waiting for meeting audio. If this persists, check recording permissions in the meeting.':'');
    $('#bot-error').hidden=!$('#bot-error').textContent;
    $('#bot-issue').hidden=!$('#bot-error').textContent;
    if(connectionIssue.hidden)hideConnectionIssue();
    $('#bot-status').classList.toggle('sr-only',active&&bot.state==='joined_recording'&&connector.audio_connected&&!botBusy&&bot.desired_state!=='left'&&(!agent||agent.phase==='listening'));
    $('#bot-stop').hidden=!active||!agent;
    $('#bot-join').hidden=active||meeting.status==='ended'||!!socket;
    $('#bot-join').disabled=botBusy||!connector.configured||!!socket||!!meeting.recording||starting||stopping;
    $('#bot-leave').hidden=!active;$('#bot-leave').disabled=botBusy||bot?.desired_state==='left';
    $('#bot-agent-controls').hidden=!active||!agent;
    if(agent){
      $('#bot-chat-enabled').checked=agent.chat_enabled;$('#bot-voice-enabled').checked=agent.voice_enabled;
      $('#bot-chat-enabled').disabled=botBusy;$('#bot-voice-enabled').disabled=botBusy||!agent.voice_available;
      $('#bot-stop').disabled=botBusy||!agent.voice_enabled;
      $('#bot-stop').hidden=!active||!['thinking','searching','speaking','paused'].includes(agent.phase);
    }
    const events=[...(agent?.events||[]),...(meeting.browser_answers||[])].sort((a,b)=>a.created_at-b.created_at).slice(-20);
    const latestSourceButton=$('#recording-answer-sources');
    latestSourceButton.hidden=!meeting.browser_answers?.find(e=>e.id===latestSourceButton.dataset.answerId)?.citations?.length;
    $('#bot-agent-history').hidden=!events.length;
    $('#meeting-activity-empty').hidden=!!events.length;
    setHTML($('#bot-agent-events'),events.map(e=>`<li><p class="muted">${esc({private:'Private reply to sender',public:'Meeting chat',voice:'Spoken reply'}[e.audience])} · ${esc({submitted:'Submitted to meeting chat',spoken:'Speech played',thinking:'Thinking…',searching:'Checking earlier discussion…',speaking:'Speaking…',queued:'Queued',interrupted:'Interrupted',uncertain:'Delivery unconfirmed',error:'Failed',skipped:'Skipped'}[e.status]||e.status)}</p><p>${esc(e.request)}</p>${e.response?`<p class="meeting-agent-answer">${esc(e.response)}</p>${e.citations?.length?`<button class="meeting-text-button" data-open-answer="${e.id}">View answer & sources</button>`:''}`:''}${e.answer_check&&['insufficient','conflicting'].includes(e.answer_check.support)?`<p class="muted">${esc({insufficient:'No supported answer found in the available records.',conflicting:'Sources disagree; no confirmed resolution.'}[e.answer_check.support])}</p>`:''}${e.citations?.length?`<details class="project-answer-sources"><summary>Sources · ${e.citations.length}</summary>${e.citations.map(c=>`<blockquote><strong>${esc(c.title)}${Number.isFinite(c.start_ms)?' · '+meetingTime(c.start_ms):''}${c.version?' · v'+c.version:''}</strong><p>${esc(c.unavailable?'Source unavailable':c.changed?'Source changed since this answer.':c.content)}</p>${c.unavailable?'':c.kind==='utterance'?`<button class="meeting-text-button" data-answer-passage="${c.id}">View passage</button>`:`<a href="#domain/${encodeURIComponent(c.domain_id)}/memories">Open knowledge domain</a>`}</blockquote>`).join('')}</details>`:''}${e.error?`<p class="meeting-warning">${esc(e.error)}</p>`:''}</li>`).join(''));
    if(bot&&!socket)status(active?(bot.desired_state==='left'?'Saving meeting audio…':connector.audio_connected?'Recording from Echooo AI':'Waiting for Echooo AI audio'):meeting.recordings.length?'Audio saved':'Ready to record');
  }
  function bindContent(){
    bindMenus(workspace);
    document.querySelectorAll('[data-open-answer]').forEach(b=>b.onclick=()=>openAnswer(b.dataset.openAnswer));
    document.querySelectorAll('[data-answer-passage]').forEach(b=>b.onclick=()=>{const u=meeting.utterances.find(u=>u.id===b.dataset.answerPassage);if(u)showSource({text:'Answer source',evidence_ids:[u.id]});});
    document.querySelectorAll('[data-minute-source]').forEach(b=>b.onclick=()=>showSource(minuteSources[Number(b.dataset.minuteSource)]));
    document.querySelectorAll('[data-select]').forEach(b=>{
      b.onclick=()=>{if(!window.getSelection()?.isCollapsed)return;const reply=(meeting.assistant_utterances||[]).find(u=>u.id===b.dataset.select);if(reply){openAnswer(reply.event_id);return;}selectedPassage=b.dataset.select;selectedView=b.dataset.view;stopFollowing();draw();document.getElementById(`${selectedView}-${selectedPassage}`)?.focus({preventScroll:true});};
      b.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();b.click();}};
    });
    document.querySelectorAll('[data-clear]').forEach(b=>b.onclick=()=>{selectedPassage=null;draw();});
    const liveAudio=socket&&selectedRecording===captureRecording||botActive()&&meeting.recording&&selectedRecording===meeting.recordings.at(-1)?.id;
    document.querySelectorAll('[data-play]').forEach(b=>{b.disabled=!!liveAudio;b.onclick=()=>playPassage(b.dataset.play);});
    document.querySelectorAll('[data-recording]').forEach(b=>b.onclick=()=>selectRecording(b.dataset.recording));
    document.querySelectorAll('[data-delete-recording]').forEach(b=>b.onclick=()=>openDialog(`Delete ${recordingLabel(b.dataset.deleteRecording)}`, '<p>This removes this recording, its transcript and summaries. Other recordings remain available.</p>',async()=>{
      const rid=b.dataset.deleteRecording,next=await api(`${base}/recordings/${rid}`,'DELETE');if(disposed)return;
      if(selectedRecording===rid){$('#meeting-player').pause();$('#meeting-player').removeAttribute('src');$('#meeting-player').load();}
      meeting=next;draw();loadSelectedAudio();toast('Recording and its associated content deleted.');
    },'Delete recording'));
    document.querySelectorAll('[data-edit]').forEach(b=>b.onclick=()=>{
      const u=meeting.utterances.find(u=>u.id===b.dataset.edit);
      openDialog('Correct transcript',field('speaker','Speaker',speakerName(u.speaker),'text','required maxlength="80"')+`<div class="form-field"><label for="meeting-correction">Original words</label><textarea id="meeting-correction" name="content" required maxlength="6000">${esc(u.content)}</textarea></div>`,async fd=>{const since=liveUpdates.version;const next=await api(`${base}/utterances/${u.id}`,'PATCH',{speaker:fd.get('speaker')===speakerName(u.speaker)?u.speaker:fd.get('speaker'),content:fd.get('content')});if(disposed)return;merge(next,since);draw();toast('Transcript corrected. Update notes to include the correction.');});
    });
  }
  let answerRevision=0;
  const answerDialog=$('#meeting-answer-dialog');
  $('#close-meeting-answer').onclick=()=>answerDialog.close();
  const stopAnswerAudio=()=>answerDialog.querySelectorAll('.answer-source-player').forEach(player=>{player.pause();player.onloadedmetadata=null;player.onerror=null;});
  answerDialog.addEventListener('close',()=>{answerRevision++;stopAnswerAudio();activeAnswer=null;});
  function jumpToPassage(uid,play=false){
    const u=meeting.utterances.find(u=>u.id===uid);
    if(!u){toast('Source unavailable');return;}
    if(answerDialog.open&&activeAnswer){
      answerReturn={eid:activeAnswer,sid:uid,scroll:answerDialog.scrollTop,
        expanded:[...answerDialog.querySelectorAll('.answer-evidence details')].map(d=>d.open),
        origin:{panel:activePanel,recording:selectedRecording,passage:selectedPassage,view:selectedView,
          scroll:window.scrollY,follow:$('#meeting-follow').checked,followPlayback:$('#follow-playback').checked}};
      $('#return-to-answer').hidden=false;
    }
    answerDialog.close();$('#meeting-source-dialog').close();$('#meeting-activity-dialog').close();
    if(selectedRecording!==(u.recording_id||'notes'))selectRecording(u.recording_id||'notes');
    selectedPassage=u.id;selectedView='full';stopFollowing();setPanel('transcript');draw();
    if(u.recording_id)loadSelectedAudio(u.start_ms,play);
    const phrase=openPassage(u.id);phrase?.scrollIntoView({block:'center'});phrase?.focus({preventScroll:true});
    history.replaceState(null,'',`#meetings/${encodeURIComponent(id)}/passages/${encodeURIComponent(uid)}`);
  }
  async function openAnswer(eid,sid,restore=null){
    if(!restore){answerReturn=null;$('#return-to-answer').hidden=true;}
    activeAnswer=eid;
    const revision=++answerRevision;
    $('#meeting-activity-dialog').close();
    stopAnswerAudio();
    const detail=$('#meeting-answer-detail');detail.innerHTML='<p role="status">Loading answer…</p>';
    if(!answerDialog.open)answerDialog.showModal();
    history.replaceState(null,'',answerLink(id,eid,sid));
    try{
      const result=await api(`${base}/answers/${encodeURIComponent(eid)}`);
      if(disposed||revision!==answerRevision||!answerDialog.open)return;
      const e=result.event;
      const status={spoken:'Speech played',speaking:'Speaking…',thinking:'Thinking…',searching:'Checking earlier discussion…',sending:'Preparing speech…',interrupted:'Interrupted',error:'Failed'}[e.status]||e.status;
      detail.innerHTML=`<p class="answer-detail-status">${esc(status)}</p><section class="answer-detail-question" aria-label="Question"><h3>Question</h3><p>${esc(e.request)}</p></section>${answerTriggers(result.triggers)}<section class="answer-detail-response" aria-label="Answer"><h3>Answer</h3><p>${esc(e.response||'No answer yet.')}</p></section>${e.error?`<p class="meeting-warning">${esc(e.error)}</p>`:''}${answerSources(result,id,eid,meeting.utterances)}`;
      detail.querySelectorAll('[data-trigger-jump]').forEach(b=>b.onclick=()=>jumpToPassage(b.dataset.triggerJump));
      detail.querySelectorAll('[data-citation-jump]').forEach(b=>b.onclick=()=>jumpToPassage(b.dataset.citationJump));
      detail.querySelectorAll('[data-citation-play]').forEach(b=>{
        const source=result.citations.find(c=>c.id===b.dataset.citationPlay);
        const live=source.recording_id===captureRecording||meeting.recording&&source.recording_id===meeting.recordings.at(-1)?.id;
        b.disabled=!!live;if(live)b.title='Original audio is available after recording stops.';
        b.onclick=()=>{
          const player=b.closest('.answer-source').querySelector('.answer-source-player');
          stopAnswerAudio();player.hidden=false;
          const start=Math.max(0,Number(b.dataset.playStart)||0)/1000,end=Number(b.dataset.playEnd)/1000;
          player.ontimeupdate=()=>{if(Number.isFinite(end)&&player.currentTime>=end+.5)player.pause();};
          player.onerror=()=>toast('Could not play the source audio.');
          const play=()=>{player.currentTime=Math.min(start,Number.isFinite(player.duration)?player.duration:start);player.play().catch(error=>{if(error.name!=='AbortError')toast('Use the audio controls to play this source.');});};
          if(player.readyState>=1)play();
          else{player.onloadedmetadata=play;player.src=`/api${base}/recordings/${encodeURIComponent(source.recording_id)}/audio`;player.load();}
        };
      });
      detail.querySelectorAll('[data-copy-source]').forEach(a=>a.onclick=async event=>{
        event.preventDefault();
        try{await navigator.clipboard.writeText(new URL(a.getAttribute('href'),location.href).href);toast('Source link copied.');}
        catch{toast('Copy the source link from the link menu.');}
      });
      if(sid){const source=[...detail.querySelectorAll('.answer-source')].find(card=>JSON.parse(card.dataset.citationIds||'[]').includes(sid));if(source){for(let p=source.parentElement;p&&p!==detail;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;if(!restore){source.tabIndex=-1;source.scrollIntoView({block:'center'});source.focus({preventScroll:true});}}}
      if(restore){detail.querySelectorAll('.answer-evidence details').forEach((d,i)=>{d.open=!!restore.expanded[i];});answerDialog.scrollTop=restore.scroll;detail.querySelector(`[data-citation-jump="${restore.sid}"]`)?.focus({preventScroll:true});}
    }catch(error){if(!disposed&&revision===answerRevision)detail.innerHTML=`<p role="status">${esc(error.message)}</p>`;}
  }
  $('#return-to-answer').onclick=()=>{
    const previous=answerReturn;if(!previous)return;
    answerReturn=null;$('#return-to-answer').hidden=true;
    const origin=previous.origin;
    const changedRecording=selectedRecording!==origin.recording;
    if(changedRecording)selectedRecording=origin.recording;
    selectedPassage=origin.passage;selectedView=origin.view;setPanel(origin.panel);draw();
    if(changedRecording)loadSelectedAudio();
    $('#meeting-follow').checked=origin.follow;$('#follow-playback').checked=origin.followPlayback;
    requestAnimationFrame(()=>window.scrollTo({top:origin.scroll,behavior:'instant'}));
    openAnswer(previous.eid,previous.sid,previous);
  };
  function showSource(item){
    const origin=activePanel==='summary'?{scroll:window.scrollY,recording:selectedRecording,focus:document.activeElement}:null;
    const dialog=$('#meeting-source-dialog');$('#meeting-source-point').textContent=item.text;
    const passages=meeting.utterances.filter(u=>item.evidence_ids.includes(u.id)).sort((a,b)=>a.start_ms-b.start_ms);
    $('#meeting-source-passages').innerHTML=passages.map(u=>`<article class="minute-source-passage"><p class="muted">${esc(item.speaker_names?.[u.id]||speakerName(u.speaker))}${u.recording_id?` · ${meetingTime(u.start_ms)}`:''}</p><p>${esc(u.content)}</p><button class="meeting-text-button" data-source-jump="${u.id}">Go to transcript${u.recording_id?` · ${meetingTime(u.start_ms)}`:''}</button></article>`).join('')||'<p class="muted">This transcript evidence is no longer available.</p>';
    dialog.querySelectorAll('[data-source-jump]').forEach(button=>button.onclick=()=>{
      sourceReturn=origin;
      jumpToPassage(button.dataset.sourceJump);
    });
    dialog.showModal();
  }
  function selectMeetingTab(panel){
    history.replaceState(null,'',`#meetings/${encodeURIComponent(id)}/${panel}`);
    const origin=panel==='summary' && sourceReturn;
    if(!origin){setPanel(panel);return;}
    sourceReturn=null;
    if(origin.recording!==selectedRecording)selectRecording(origin.recording);
    setPanel('summary');
    if(origin.fid)findingsPanel.reveal(origin.fid);
    else {window.scrollTo({top:origin.scroll,behavior:'instant'});if(origin.focus?.isConnected)origin.focus.focus({preventScroll:true});}
  }
  $('#close-meeting-source').onclick=()=>$('#meeting-source-dialog').close();
  function loadSelectedAudio(ms=0,autoplay=false){
    const player=$('#meeting-player');player.pause();player.onloadedmetadata=null;playingId=null;followedId=null;
    player.playbackRate=Number($('#play-speed').value);syncPlayback(false);
    $('#meeting-playback').hidden=true;
    const live=meeting.recording&&selectedRecording===meeting.recordings.at(-1)?.id;
    waveform.load(selectedRecording==='notes'||live?null:`${base}/recordings/${selectedRecording}/waveform`);
    if(selectedRecording==='notes'||live){player.removeAttribute('src');player.load();return;}
    const url=`/api${base}/recordings/${selectedRecording}/audio`,seek=()=>{if(disposed)return;player.playbackRate=Number($('#play-speed').value);player.currentTime=Math.min(ms/1000,Number.isFinite(player.duration)?player.duration:ms/1000);syncPlayback();if(autoplay)player.play().catch(e=>{if(e.name!=='AbortError'&&!disposed)toast(e.message);});};
    if(player.getAttribute('src')!==url){player.onloadedmetadata=seek;player.src=url;player.load();}else if(Number.isFinite(player.duration))seek();else{player.onloadedmetadata=seek;player.load();}
    syncPlayback(false);
  }
  function selectRecording(rid){stopFollowing();selectedRecording=rid;selectedPassage=null;searchQuery='';searchIndex=-1;searchIds=[];$('#transcript-search').value='';analysisMessage='';analysisError=false;showPartial('');draw();loadSelectedAudio();panelScroll.transcript=panelScroll.summary=0;$('.meeting-reader-toolbar').scrollIntoView({block:'start',behavior:'instant'});}
  function playPassage(uid){const u=meeting.utterances.find(u=>u.id===uid);if(!u?.recording_id)return;if(selectedRecording!==u.recording_id){selectedRecording=u.recording_id;draw();}loadSelectedAudio(u.start_ms,true);}

  function stopFollowing(){$('#meeting-follow').checked=false;$('#follow-playback').checked=false;$('#meeting-latest').hidden=!socket&&!meeting.recording;$('#meeting-read-status').textContent='Auto-follow paused';}
  function updateSearchState(records){
    const previous=searchIds[searchIndex];searchIds=transcriptMatches(groupTranscript(records).flatMap(g=>g.records),searchQuery);searchIndex=previous?searchIds.indexOf(previous):-1;
    $('#transcript-search-status').textContent=!searchQuery?'':!searchIds.length?'No matches in this recording.':`${searchIndex<0?'':`${searchIndex+1} of `}${searchIds.length} matching passages · Enter for next`;
    $('#search-prev').disabled=$('#search-next').disabled=!searchIds.length;$('#search-clear').disabled=!searchQuery;
  }
  function openPassage(uid){
    const phrase=document.getElementById(`full-${hiddenEchoTargets.get(uid)||uid}`);if(!phrase)return null;
    for(let parent=phrase.parentElement;parent;parent=parent.parentElement)if(parent.tagName==='DETAILS')parent.open=true;
    setPanel('transcript');return phrase;
  }
  function navigateMatch(direction){
    if(!searchIds.length)return;stopFollowing();
    searchIndex=(searchIndex+(direction<0&&searchIndex<0?0:direction)+searchIds.length)%searchIds.length;
    const uid=searchIds[searchIndex];
    document.querySelectorAll('.search-current').forEach(el=>el.classList.remove('search-current'));
    const phrase=openPassage(uid);phrase?.classList.add('search-current');phrase?.scrollIntoView({block:'center'});
    $('#transcript-search-status').textContent=`${searchIndex+1} of ${searchIds.length} matching passages`;
  }
  function applySearch(){
    clearTimeout(searchTimer);stopFollowing();searchQuery=$('#transcript-search').value.trim();searchIndex=-1;
    draw();searchIds.forEach(openPassage);
  }
  function syncPlayback(allowScroll=true){
    if(disposed)return;
    const player=$('#meeting-player'),matchesSource=player.getAttribute('src')===`/api${base}/recordings/${selectedRecording}/audio`;
    const ready=matchesSource&&!player.error;
    const duration=ready&&Number.isFinite(player.duration)?player.duration:0;
    const position=ready?player.currentTime:0,slider=$('#play-position');
    const elapsed=meetingTime(position*1000),total=meetingTime(duration*1000);
    $('#play-toggle').disabled=!ready;
    $('#play-toggle').setAttribute('aria-label',player.paused?'Play recording':'Pause recording');
    $('#play-toggle').classList.toggle('is-playing',!player.paused);
    $('#play-elapsed').textContent=elapsed;$('#play-duration').textContent=total;
    slider.disabled=$('#play-back').disabled=$('#play-forward').disabled=!duration;
    waveform.progress(duration?position/duration:0);
    slider.max=String(duration);slider.value=String(position);
    slider.setAttribute('aria-valuetext',`${elapsed} of ${total}`);
    playingId=ready&&(!player.paused||position>0)&&!player.ended?playingUtterance(playbackRecords,position*1000):null;
    const phrase=playingId&&document.getElementById(`full-${hiddenEchoTargets.get(playingId)||playingId}`);
    const previous=$('#meeting-transcript .playing');
    if(previous!==phrase){
      previous?.classList.remove('playing');previous?.removeAttribute('aria-current');
      if(phrase){phrase.classList.add('playing');phrase.setAttribute('aria-current','time');}
    }
    if(allowScroll&&playingId&&activePanel==='transcript'&&!document.querySelector('dialog[open]')&&$('#follow-playback').checked&&followedId!==playingId){
      followedId=playingId;openPassage(playingId)?.scrollIntoView({block:'center'});
    }
  }
  function seekBy(seconds){
    const player=$('#meeting-player');if(!Number.isFinite(player.duration))return;
    player.currentTime=Math.max(0,Math.min(player.duration,player.currentTime+seconds));syncPlayback();
  }
  function updateDockSpace(){
    const height=dock.hidden?0:Math.ceil(dock.getBoundingClientRect().height);
    document.documentElement.style.setProperty('--meeting-dock-height',`${height}px`);
    // Size only fixed controls; the document owns transcript and summary scrolling.
    const main=$('.main').getBoundingClientRect();
    dock.style.left=`${Math.max(0,main.left)}px`;dock.style.right=`${Math.max(0,innerWidth-main.right)}px`;
    document.documentElement.style.setProperty('--meeting-nav-height',`${Math.ceil($('.meeting-reader-toolbar').getBoundingClientRect().height)}px`);
  }
  const onFocus=e=>{
    if(e.target.matches('.meeting-splitter'))return;
    if(!e.target.closest('#panel-transcript,#panel-summary')||!e.target.matches('button,input,summary,[tabindex],a'))return;
    const rect=e.target.getBoundingClientRect(),bottom=dock.hidden?innerHeight:dock.getBoundingClientRect().top;
    if(rect.bottom>bottom||rect.top<$('.meeting-reader-toolbar').getBoundingClientRect().bottom)e.target.scrollIntoView({block:'center'});
  };
  const resizeObserver=new ResizeObserver(updateDockSpace);resizeObserver.observe(dock);resizeObserver.observe($('.meeting-reader-toolbar'));window.addEventListener('resize',updateDockSpace);
  workspace.addEventListener('focusin',onFocus);
  document.querySelectorAll('[data-panel]').forEach(b=>{
    b.onmousedown=e=>{if(e.button===0){e.preventDefault();b.focus({preventScroll:true});}};
    b.onclick=()=>selectMeetingTab(b.dataset.panel);
    b.onkeydown=e=>{if(['ArrowLeft','ArrowRight','Home','End'].includes(e.key)){e.preventDefault();const panels=['transcript','summary'],index=panels.indexOf(b.dataset.panel);const panel=e.key==='Home'?panels[0]:e.key==='End'?panels.at(-1):panels[(index+1)%panels.length];selectMeetingTab(panel);$(`#tab-${panel}`).focus({preventScroll:true});}};
  });
  // User scroll intent pauses following; programmatic source/search jumps do not.
  const onReadIntent=e=>{
    if(e.target.closest?.('dialog,select,[role="listbox"],.sidebar,.meeting-agent-work,.meeting-splitter'))return;
    if(e.type==='keydown'&&(!['ArrowUp','ArrowDown','PageUp','PageDown','Home','End',' '].includes(e.key)||e.target.closest?.('input,textarea,button,[role="button"],[role="tab"],[role="combobox"],summary')))return;
    if(e.type==='wheel'&&!e.deltaY)return;
    if($('#meeting-follow').checked||$('#follow-playback').checked)stopFollowing();
  };
  window.addEventListener('wheel',onReadIntent,{passive:true});window.addEventListener('touchmove',onReadIntent,{passive:true});window.addEventListener('keydown',onReadIntent);
  const activity=$('#meeting-activity-dialog');
  $('#meeting-activity').onclick=()=>{$('#recording-menu').open=false;activity.showModal();};
  $('#close-meeting-activity').onclick=()=>activity.close();
  activity.addEventListener('close',()=>$('#recording-menu > summary')?.focus({preventScroll:true}));
  activity.addEventListener('click',e=>{if(e.target===activity){const r=activity.getBoundingClientRect();if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)activity.close();}});
  $('#meeting-latest').onclick=()=>{setPanel('transcript');$('#meeting-follow').checked=true;$('#follow-playback').checked=false;liveChanged();};
  $('#recording-picker').onchange=e=>selectRecording(e.target.value);
  $('#meeting-reprocess').onclick=async()=>{
    if(!window.confirm('Reprocess the entire recording with AssemblyAI? This uses additional transcription service and may incur charges. Existing manual edits are preserved. An unconfirmed earlier submission may also be charged.'))return;
    try{$('#meeting-reprocess').disabled=true;meeting=await api(`${base}/recordings/${selectedRecording}/transcribe`,'POST',{mode:'full'});draw();}
    catch(e){toast(e.message);}finally{if(!disposed)$('#meeting-reprocess').disabled=false;}
  };
  $('#meeting-repair').onclick=async()=>{try{$('#meeting-repair').disabled=true;meeting=await api(`${base}/recordings/${selectedRecording}/transcribe`,'POST');draw();}catch(e){toast(e.message);}finally{if(!disposed)$('#meeting-repair').disabled=false;}};
  function toggleSearch(open){
    searchOpen=open;
    $('.meeting-search').hidden=!open||activePanel!=='transcript';
    $('#meeting-search-toggle').setAttribute('aria-expanded',String(open&&activePanel==='transcript'));
    if(open)$('#transcript-search').focus({preventScroll:true});
    else {$('#transcript-search').value='';applySearch();$('#meeting-search-toggle').focus({preventScroll:true});}
    updateDockSpace();
  }
  $('#meeting-search-toggle').onclick=()=>toggleSearch(!searchOpen);
  $('#search-close').onclick=()=>toggleSearch(false);
  $('#transcript-search').oninput=()=>{clearTimeout(searchTimer);searchTimer=setTimeout(applySearch,120);};
  $('#transcript-search').onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();if(searchQuery!==e.target.value.trim())applySearch();navigateMatch(e.shiftKey?-1:1);}else if(e.key==='Escape'){e.preventDefault();toggleSearch(false);}};
  $('#search-prev').onclick=()=>navigateMatch(-1);$('#search-next').onclick=()=>navigateMatch(1);
  $('#search-clear').onclick=()=>{$('#transcript-search').value='';applySearch();$('#transcript-search').focus();};
  const audioPlayer=$('#meeting-player');
  $('#play-toggle').onclick=()=>{if(audioPlayer.paused)audioPlayer.play().catch(e=>{if(e.name!=='AbortError'&&!disposed)toast(e.message);});else audioPlayer.pause();};
  $('#play-position').oninput=e=>{audioPlayer.currentTime=Number(e.target.value);syncPlayback();};
  $('#play-volume').oninput=e=>{audioPlayer.volume=Number(e.target.value);};
  $('#play-back').onclick=()=>seekBy(-10);$('#play-forward').onclick=()=>seekBy(10);
  $('#play-speed').onchange=()=>{$('#meeting-player').playbackRate=Number($('#play-speed').value);};
  for(const event of ['timeupdate','play','pause','seeked','ended','emptied','durationchange'])audioPlayer.addEventListener(event,()=>syncPlayback(event!=='ended'));
  $('#meeting-player').onerror=()=>{if(audioPlayer.getAttribute('src')){const note=$('#meeting-playback');note.textContent='Audio unavailable. Try reselecting the recording.';note.hidden=false;syncPlayback(false);}};
  $('#follow-playback').onchange=()=>{if($('#follow-playback').checked){$('#meeting-follow').checked=false;followedId=null;syncPlayback();}};
  $('#meeting-follow').onchange=()=>{if($('#meeting-follow').checked)$('#follow-playback').checked=false;liveChanged();};
  function merge(next,since=liveUpdates.version){
    const previous=meeting.recordings.at(-1)?.id||'notes',latest=next.recordings.at(-1)?.id;
    if(botActive()&&latest&&latest!==previous&&selectedRecording===previous&&$('#meeting-follow').checked)selectedRecording=latest;
    const known=new Set(next.utterances.map(u=>u.id));const extra=socket?meeting.utterances.filter(u=>!known.has(u.id)&&u.recording_id===captureRecording):[];
    meeting={...next,utterances:liveUpdates.merge([...next.utterances,...extra],since)};
    if(botActive())captureRecording=latest;
  }
  async function refresh(){
    if(refreshing){refreshAgain=true;return;}
    refreshing=true;const since=liveUpdates.version;
    try{
      const next=await api(base);
      if(!disposed){
        const count=transcriptRecords(meeting).length,previous=selectedRecording;
        const remoteStopped=meeting.recording&&!next.recording;
        merge(next,since);draw();
        if(previous!==selectedRecording||remoteStopped)loadSelectedAudio();
        if(transcriptRecords(meeting).length>count)liveChanged();
      }
    }finally{
      refreshing=false;
      if(refreshAgain&&!disposed){refreshAgain=false;refresh().catch(()=>{});}
    }
  }
  function receiveLive(p){
    if(disposed)return;
    if(p.type==='findings'||p.type==='interventions'||p.type==='answer_activity'||p.type==='jira_followups'){refresh().catch(()=>{});return;}
    if(p.type==='resync'){liveDraft=null;showPartial('');refresh().catch(()=>{});return;}
    if(p.type==='partial'){
      liveDraft=p.text?p:null;
      if(!meeting.recordings.some(r=>r.id===p.recording_id))refresh().catch(()=>{});
      if(selectedRecording===p.recording_id){showPartial(p.text,p.speaker);if(p.text)liveChanged();}
    }
    if(p.type==='utterance'){
      const u=p.utterance,index=meeting.utterances.findIndex(old=>old.id===u.id);
      const previous=index<0?null:meeting.utterances[index];
      liveUpdates.receive(u);
      if(index<0)meeting.utterances.push(u);else meeting.utterances[index]=u;
      if(!meeting.recordings.some(r=>r.id===u.recording_id))refresh().catch(()=>{});
      if(selectedRecording===u.recording_id){
        playbackRecords=recordingContent(meeting,selectedRecording).records;
        updateSearchState(playbackRecords);renderTranscript(playbackRecords);bindContent();
        if(liveDraft?.recording_id===selectedRecording)showPartial(liveDraft.text,liveDraft.speaker);
        if(!previous)liveChanged();
      }
    }
  }
  if(typeof EventSource!=='undefined'){
    eventFeed=new EventSource(`/api${base}/events`);
    eventFeed.onopen=()=>{feedConnected=true;};
    eventFeed.onerror=()=>{feedConnected=false;};
    eventFeed.onmessage=event=>{try{receiveLive(JSON.parse(event.data));}catch(error){console.warn('Live transcript update failed',error);}};
  }
  function requestAnalysis(force=false,rid=selectedRecording){
    if(disposed)return Promise.resolve();if(analysisTask)return analysisTask;
    analysisRecording=rid;analysisMessage='';analysisError=false;
    analysisTask=Promise.resolve().then(()=>runAnalysis(force,rid)).finally(()=>{analysisTask=null;if(!disposed)draw();});draw();return analysisTask;
  }
  async function runAnalysis(force,rid){
    if(!recordingContent(meeting,rid).records.length)return;
    let remaining=Infinity;analysisError=false;
    try{
      while(!disposed&&remaining){
        const since=liveUpdates.version;const next=await api(`${base}/minutes${scope(rid)}${force?'&force=true':''}`,'POST');if(disposed)return;force=false;merge(next,since);draw();
        const nextRemaining=next.summary_remaining;
        if(nextRemaining>=remaining)throw new Error('No summary returned. Please retry.');remaining=nextRemaining;
      }
      analysisMessage='';
    }catch(e){analysisMessage=e.message;analysisError=true;}
    finally{if(!disposed)draw();}
  }
  async function updateRecording(rid){if(rid)await requestAnalysis(false,rid);}
  function release(){followupsPanel.stop();interventionsPanel.stopLocalSpeech();browserSpeech.close();$('#recording-answer-stop')?.setAttribute('disabled','');capture?.disconnect();audioInput?.close();context?.close().catch(()=>{});capture=audioInput=context=null;}
  function flush(){if(!pendingBuffers.length||socket?.readyState!==WebSocket.OPEN)return;const pcm=new Uint8Array(pendingBuffers.reduce((n,b)=>n+b.byteLength,0));let offset=0;for(const b of pendingBuffers){pcm.set(new Uint8Array(b),offset);offset+=b.byteLength;}pendingBuffers=[];socket.send(pcm);}
  async function stop(){browserSpeech.cancelAnswer();interventionsPanel.stopLocalSpeech();if(!socket||stopping)return;stopping=true;status('Saving final speech…');if(capture){await new Promise(resolve=>{const timeout=setTimeout(()=>{captureFlushed=null;resolve();},500);captureFlushed=()=>{clearTimeout(timeout);captureFlushed=null;resolve();};capture.port.postMessage({type:'flush'});});}release();flush();if(socket.readyState===WebSocket.OPEN)socket.send('stop');else socket.close();status('Saving final speech…');draw();}
  async function start(includeTab,singleSpeaker){
    if(starting||disposed||socket||$('#meeting-record').disabled)return;
    starting=true;stopping=false;pendingBuffers=[];captureAnchor=null;warning('');$('#meeting-player').pause();draw();
    status(includeTab?'Choose a tab and share its audio…':'Connecting microphone…');
    try{
      audioInput=new MeetingAudio({onEnded:()=>{warning('An audio source stopped. Recording ended automatically.');if(socket)stop();}});
      await audioInput.open(includeTab);if(disposed){release();return;}
      status('Connecting recording…');
      socket=new WebSocket(`${location.protocol==='https:'?'wss':'ws'}://${location.host}/ws/meetings/${id}${singleSpeaker?'?single_speaker=1':''}`);
      browserSpeech.attach(socket);
      socket.onmessage=async event=>{
        const p=JSON.parse(event.data);if(disposed)return;if(browserSpeech.receive(p))return;if(p.type==='warning')warning(p.message);
        if(p.type==='transcription'){const rec=meeting.recordings.find(r=>r.id===p.recording_id);if(rec)rec.transcription=p.state;updateHealth();findingsPanel.render(meeting);}
        if(p.type==='ready'){
          if(stopping)return;
          browserSpeech.configure($('#recording-answer-enabled').checked,audioInput?.echoCancellation);
          $('#recording-answer-status').hidden=true;
          $('#recording-answer-text').textContent='';$('#recording-answer-text').hidden=true;$('#recording-answer-content').hidden=true;
          recordingRate=p.recording.sample_rate;captureRecording=p.recording.id;selectedRecording=captureRecording;meeting.recordings.push(p.recording);meeting.recording=true;setPanel('transcript');$('#meeting-follow').checked=true;warning('');draw();loadSelectedAudio();
          try{
            context=new AudioContext();await context.audioWorklet.addModule('/static/capture-worklet.js?v=timing-7');if(disposed||stopping||!socket){release();return;}
            capture=new AudioWorkletNode(context,'pcm16-capture',{processorOptions:{targetSampleRate:recordingRate,chunkSamples:recordingRate/10,reportAnchors:true}});
            capture.port.onmessage=({data})=>{if(data?.type==='capture_anchor'){captureAnchor=data;return;}if(data?.type==='flushed'){captureFlushed?.();return;}if(!socket||!(data instanceof ArrayBuffer))return;pendingBuffers.push(data);flush();if(socket.bufferedAmount>recordingRate*20){warning('Connection too slow. Pausing; acknowledged audio is saved.');stop();}};
            audioInput.connect(context,capture);capture.connect(context.destination);await context.resume();if(disposed||stopping)return;status(includeTab?'Recording · tab + microphone':'Recording · microphone');draw();
          }catch(e){warning(e.message);stop();}
        }
        if(p.type==='saved'){const rec=meeting.recordings.find(r=>r.id===captureRecording);if(rec)rec.samples=p.samples;updateClock();status(`Recording · ${includeTab?'tab + microphone':'microphone'} · ${meetingTime(p.samples/recordingRate*1000)} saved`);}
        if(p.type==='partial'&&!feedConnected)receiveLive({...p,recording_id:captureRecording});
        if(p.type==='utterance'&&!feedConnected){receiveLive({type:'partial',text:'',recording_id:captureRecording});receiveLive(p);}
      };
      socket.onclose=()=>{const rid=captureRecording;liveDraft=null;release();socket=null;stopping=false;meeting.recording=false;captureRecording=null;if(!disposed){showPartial('');$('#meeting-latest').hidden=true;$('#meeting-read-status').textContent='';status('Audio saved');draw();refresh().then(()=>{if(!disposed){loadSelectedAudio();if(!meeting.transcription_available)return updateRecording(rid);}}).catch(e=>toast(e.message));}};
      socket.onerror=()=>warning('Connection failed. Check your connection and retry.');
    }catch(e){release();warning(e.message);status('Recording not started');}
    finally{starting=false;if(!disposed)draw();}
  }
  $('#recording-answer-enabled').onchange=()=>{
    if(socket?.readyState===WebSocket.OPEN)browserSpeech.configure($('#recording-answer-enabled').checked,audioInput?.echoCancellation);
    if(!socket)$('#recording-answer-status').hidden=true;
  };
  const answerResizeObserver=new ResizeObserver(()=>{
    const text=$('#recording-answer-text');
    $('#recording-answer-expand').hidden=text.hidden||text.scrollHeight<=text.clientHeight&&!text.classList.contains('expanded');
  });
  answerResizeObserver.observe($('#recording-answer-text'));
  $('#recording-answer-expand').onclick=()=>{
    const expanded=$('#recording-answer-text').classList.toggle('expanded');
    $('#recording-answer-expand').setAttribute('aria-expanded',String(expanded));
    $('#recording-answer-expand').textContent=expanded?'Show less':'Show more';
  };
  $('#recording-answer-stop').onclick=()=>browserSpeech.cancelAnswer();
  const stopBrowserSpeech=()=>{browserSpeech.close();followupsPanel.stop();};window.addEventListener('pagehide',stopBrowserSpeech);
  const recordingDialog=$('#meeting-recording-dialog');
  $('#close-meeting-recording').onclick=()=>recordingDialog.close();
  recordingDialog.addEventListener('close',()=>{if(!disposed&&!$('#meeting-record').disabled)$('#meeting-record').focus({preventScroll:true});});
  recordingDialog.addEventListener('click',e=>{if(e.target===recordingDialog){const r=recordingDialog.getBoundingClientRect();if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)recordingDialog.close();}});
  recordingDialog.querySelectorAll('[data-record-source]').forEach(button=>{
    button.onclick=()=>{
      recordingDialog.close();
      // Keep the permission request within the source button's user activation.
      start(button.dataset.recordSource==='tab',$('#single-speaker').checked);
    };
  });
  $('#meeting-record').onclick=()=>{
    if(socket)return stop();
    $('#single-speaker').checked=false;
    recordingDialog.showModal();
  };
  $('#meeting-analyze').onclick=()=>requestAnalysis(true);$('#meeting-regenerate').onclick=()=>{$('#summary-menu').open=false;requestAnalysis(true);};
  $('#meeting-text').onclick=()=>{$('#recording-menu').open=false;openDialog('Add text note',field('speaker','Speaker','Unidentified speaker','text','required maxlength="80"')+'<div class="form-field"><label for="meeting-text-input">Spoken words</label><textarea id="meeting-text-input" name="content" required maxlength="6000"></textarea></div>',async fd=>{await api(`${base}/utterances`,'POST',{speaker:fd.get('speaker'),content:fd.get('content')});selectedRecording='notes';await refresh();if(!disposed)loadSelectedAudio();},'Add note');};
  $('#meeting-project').onclick=()=>{$('#meeting-project').closest('details').open=false;editMeetingKnowledge({api,openDialog,meeting,onSave:async k=>{meeting.knowledge=k;await refresh();}}).catch(e=>toast(e.message));};
  $('#prepare-project-updates').onclick=async()=>{projectUpdatesBusy=true;projectUpdateError='';drawProject();try{const drafts=await api(`${base}/memory-proposals`,'POST');await refresh();if(!drafts.length){projectUpdateError='No supported project changes were found.';}}catch(e){projectUpdateError=e.message;}finally{projectUpdatesBusy=false;drawProject();}};
  $('#bot-join').onclick=()=>openDialog('Invite Echooo AI',`${field('meeting_url','Meeting link','','url','required maxlength="2048" placeholder="https://meet.google.com/…"')}${field('bot_name','Participant name','Echooo AI','text','required maxlength="60"')}<p>Echooo joins as an AI participant and records the meeting. Let participants know; the host may need to admit it.</p>`,async fd=>{
    botBusy=true;draw();
    try{meeting.connector=await api(`${base}/bot`,'POST',{meeting_url:fd.get('meeting_url'),bot_name:fd.get('bot_name')});await refresh();}
    finally{botBusy=false;draw();}
  },'Join meeting');
  $('#bot-leave').onclick=async()=>{
    botBusy=true;draw();
    try{meeting.connector=await api(`${base}/bot/leave`,'POST');await refresh();}
    catch(e){toast(e.message);}finally{botBusy=false;draw();}
  };
  const agentControl=async(path,method,body)=>{
    botBusy=true;draw();
    try{meeting.connector=await api(`${base}/bot/${path}`,method,body);}
    catch(e){toast(e.message);}finally{botBusy=false;draw();}
  };
  $('#bot-stop').onclick=()=>agentControl('stop','POST');
  const updateAgent=()=>agentControl('agent','PATCH',{chat_enabled:$('#bot-chat-enabled').checked,voice_enabled:$('#bot-voice-enabled').checked});
  $('#bot-chat-enabled').onchange=updateAgent;$('#bot-voice-enabled').onchange=updateAgent;
  $('#meeting-end').onclick=async event=>{event.currentTarget.closest('details').open=false;try{await requestAnalysis();meeting=await api(`${base}/end`,'POST');status('Meeting ended');draw();}catch(e){toast(e.message);}};
  const timer=setInterval(()=>{if(socket&&!stopping&&!analysisTask&&captureRecording)updateRecording(captureRecording);},60000);
  const remoteTimer=setInterval(()=>{if(!disposed&&(!socket||!feedConnected||meeting.recordings.some(r=>r.transcription?.phase==='verifying')))refresh().catch(()=>{});},3000);
  const unload=e=>{if(socket){e.preventDefault();e.returnValue='';}};window.addEventListener('beforeunload',unload);
  current={dispose(){disposed=true;disposeSplit();inlineActions.dispose();sheet.dispose();window.removeEventListener('pagehide',stopBrowserSpeech);followupsPanel.dispose();jiraFollowups.dispose();interventionsPanel.dispose();findingsPanel.dispose();eventFeed?.close();clearInterval(timer);clearInterval(remoteTimer);clearTimeout(searchTimer);resizeObserver.disconnect();waveform.dispose();answerResizeObserver.disconnect();window.removeEventListener('resize',updateDockSpace);window.removeEventListener('wheel',onReadIntent);window.removeEventListener('touchmove',onReadIntent);window.removeEventListener('keydown',onReadIntent);activity.close();answerDialog.close();recordingDialog.close();workspace.removeEventListener('focusin',onFocus);window.removeEventListener('beforeunload',unload);release();flush();$('#meeting-player')?.pause();$('#meeting-source-dialog')?.close();dock.remove();document.documentElement.classList.remove('meeting-open');document.documentElement.style.removeProperty('--meeting-dock-height');document.documentElement.style.removeProperty('--meeting-nav-height');if(socket?.readyState===WebSocket.OPEN)socket.send('stop');else socket?.close();}};
  status(meeting.status==='ended'?'Meeting ended':meeting.recording?'Recording on another page':meeting.recordings.length?'Audio saved':'Ready to record');draw();loadSelectedAudio();
  const route=location.hash.slice(1).split('/').map(decodeURIComponent);
  if(route[2]==='summary'||route[2]==='review'||(meeting.status==='ended'&&!['transcript','answers','passages'].includes(route[2])))setPanel('summary');
  if(route[2]==='review'){
    enterReview=meeting.status==='ended';
    history.replaceState(null,'','#meetings/'+encodeURIComponent(id)+'/summary');
  }
  if(route[2]==='answers'&&route[3])openAnswer(route[3],route[4]==='sources'?route[5]:null);
  if(route[2]==='passages'&&route[3])jumpToPassage(route[3]);
}

function bindMenus(root){
  root.querySelectorAll('.meeting-menu').forEach(menu=>{
    menu.ontoggle=()=>{if(menu.open)root.querySelectorAll('.meeting-menu[open]').forEach(other=>{if(other!==menu)other.open=false;});};
    menu.onkeydown=e=>{if(e.key==='Escape'){menu.open=false;menu.querySelector('summary').focus();e.stopPropagation();}};
    menu.onfocusout=()=>queueMicrotask(()=>{if(!menu.contains(document.activeElement))menu.open=false;});
  });
  root.onclick=e=>root.querySelectorAll('.meeting-menu[open]').forEach(menu=>{if(!menu.contains(e.target))menu.open=false;});
}
