(function () {
  const state = {
    SEARCH_IFRAME: null,
    YOUTUBE_PLAYER: null,
    MOUSE_OVER_FRAME: null,
    IFRAME_ID: "YTSEARCH_IFRAME",
    SEARCH_BOX_VISIBILITY: false,
    YOUTUBE_RIGHT_CONTROLS: null,
    YOUTUBE_PLAYER_SEARCH_BUTTON: null,
    TRANSCRIPT_STATE: "idle", // idle | loading | ready | error
    TRANSCRIPT_CACHE: null,   // { videoId: string, cues: array }
    CURRENT_VIDEO_ID: null,
    IFRAME_VIDEO_ID: null, // video the search iframe was last built for
  };

  const helpers = {
    onUrlChange(callback) {
      let href = "";
      const check = () => {
        if (href !== window.location.href) {
          href = window.location.href;
          callback(href);
        }
      };
      // YouTube uses History API for SPA navigation
      window.addEventListener("yt-navigate-finish", check);
      window.addEventListener("popstate", check);
      // Fallback poll for edge cases
      return setInterval(check, 500);
    },
    isVideoURL(url) {
      return url.indexOf(`https://${window.location.host}/watch`) === 0;
    },
    triggerEvent(el, type) {
      if ("createEvent" in document) {
        // modern browsers, IE9+
        var e = document.createEvent("HTMLEvents");
        e.initEvent(type, false, true);
        el.dispatchEvent(e);
      } else {
        // IE 8
        var e = document.createEventObject();
        e.eventType = type;
        el.fireEvent("on" + e.eventType, e);
      }
    },
    safePostMessage(target, message, origin) {
      try {
        target?.postMessage(message, origin);
      } catch (e) {
        // Ignore dead object errors (iframe navigated away)
      }
    },
    getVideoId() {
      const params = new URLSearchParams(window.location.search);
      return params.get("v") || null;
    },
  };

  const render = {
    iframe() {
      const iframe = document.createElement("iframe");
      iframe.setAttribute("id", state.IFRAME_ID);
      iframe.style =
        "margin-left:-150px;top:10%;left:50%;position:absolute;z-index:99999;overflow:hidden;display:none;";
      iframe.addEventListener("mouseenter", () => {
        state.MOUSE_OVER_FRAME = true;
      });
      iframe.addEventListener("mouseout", () => {
        state.MOUSE_OVER_FRAME = false;
        render.byState();
      });
      return iframe;
    },
    searchButton() {
      // Idempotent: reuse if it exists
      const id = "subtitle-search-button";
      const existing = document.getElementById(id);
      if (existing) return existing;

      const btn = document.createElement("button");
      btn.type = "button";
      btn.classList.add("ytp-button");
      btn.id = id;
      btn.setAttribute("aria-label", "Subtitle search");

      const ns = "http://www.w3.org/2000/svg";
      const svg = document.createElementNS(ns, "svg");
      svg.setAttribute("viewBox", "0 0 1792 1792");
      svg.setAttribute("focusable", "false");
      svg.setAttribute("aria-hidden", "true");
      svg.classList.add("ytp-svg-fill");

      // Force consistent size + centering
      btn.style.position = "relative";
      svg.style.setProperty("width", "24px", "important");
      svg.style.setProperty("height", "24px", "important");
      svg.style.setProperty("display", "block", "important");
      svg.style.setProperty("position", "absolute", "important");
      svg.style.setProperty("top", "50%", "important");
      svg.style.setProperty("left", "50%", "important");
      svg.style.setProperty("transform", "translate(-50%, -50%)", "important");
      svg.style.setProperty("margin", "0", "important");

      const path = document.createElementNS(ns, "path");
      path.setAttribute("fill", "currentColor");
      path.setAttribute(
        "d",
        "M1216 832q0-185-131.5-316.5t-316.5-131.5-316.5 131.5-131.5 316.5 131.5 316.5 316.5 131.5 316.5-131.5 131.5-316.5zm512 832q0 52-38 90t-90 38q-54 0-90-38l-343-342q-179 124-399 124-143 0-273.5-55.5t-225-150-150-225-55.5-273.5 55.5-273.5 150-225 225-150 273.5-55.5 273.5 55.5 225 150 150 225 55.5 273.5q0 220-124 399l343 343q37 37 37 90z"
      );

      svg.appendChild(path);
      btn.appendChild(svg);

      btn.addEventListener("click", render.toggleSearchInputVisibility);

      return btn;
    },
    byState() {
      if (!state.SEARCH_IFRAME || !state.YOUTUBE_PLAYER) return;

      if (state.SEARCH_BOX_VISIBILITY) {
        state.SEARCH_IFRAME.style.display = "block";
      } else if (!state.MOUSE_OVER_FRAME) {
        // Only hide if mouse is not over frame (allow interaction to complete)
        state.SEARCH_IFRAME.style.display = "none";
      }
    },
    toggleSearchInputVisibility() {
      state.SEARCH_BOX_VISIBILITY = !state.SEARCH_BOX_VISIBILITY;
      if (state.SEARCH_BOX_VISIBILITY) {
        state.MOUSE_OVER_FRAME = false; // Reset to ensure it shows
      }
      render.byState();
      if (state.SEARCH_BOX_VISIBILITY) {
        setTimeout(() => {
          state.SEARCH_IFRAME.contentWindow.postMessage("FOCUS_INPUT", "*");
        }, 100);
      }
    },
  };

  const copyTranscript = {
    _popupObserver: null,
    _retryTimeout: null,
    _menuRetryTimeout: null,
    _isVideoMenuClick: false,
    _menuButtonListeners: new WeakSet(),

    cleanup() {
      if (this._popupObserver) {
        this._popupObserver.disconnect();
        this._popupObserver = null;
      }
      if (this._retryTimeout) {
        clearTimeout(this._retryTimeout);
        this._retryTimeout = null;
      }
      if (this._menuRetryTimeout) {
        clearTimeout(this._menuRetryTimeout);
        this._menuRetryTimeout = null;
      }
      this._isVideoMenuClick = false;
      const toast = document.getElementById("yt-copy-transcript-toast");
      if (toast) toast.remove();
    },

    formatCues(cues) {
      return cues.map(cue => {
        const totalSec = Math.floor(cue.startMs / 1000);
        const h = Math.floor(totalSec / 3600);
        const m = Math.floor((totalSec % 3600) / 60);
        const s = totalSec % 60;
        const ts = h > 0
          ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
          : `${m}:${String(s).padStart(2, "0")}`;
        return `${ts} ${cue.text}`;
      }).join("\n");
    },

    async writeToClipboard(text) {
      // Try navigator.clipboard first
      if (navigator.clipboard && navigator.clipboard.writeText) {
        try {
          await navigator.clipboard.writeText(text);
          return true;
        } catch (e) {
          // Fall through to execCommand
        }
      }
      // Fallback: execCommand
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.cssText = "position:fixed;left:-9999px;top:-9999px;opacity:0;";
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand("copy");
        ta.remove();
        if (ok) return true;
      } catch (e) {}
      return false;
    },

    showToast(message, type) {
      const existing = document.getElementById("yt-copy-transcript-toast");
      if (existing) existing.remove();

      const player = document.querySelector("#container .html5-video-player");
      if (!player) return;

      const toast = document.createElement("div");
      toast.id = "yt-copy-transcript-toast";
      const backgrounds = { success: "rgba(30,130,76,0.92)", error: "rgba(192,57,43,0.92)" };
      const bg = backgrounds[type] || "rgba(50,50,50,0.92)";
      toast.style.cssText = `position:absolute;bottom:80px;left:50%;transform:translateX(-50%);
        background:${bg};color:#fff;padding:10px 20px;border-radius:8px;font-size:14px;
        font-family:Roboto,Arial,sans-serif;z-index:100000;pointer-events:none;
        opacity:0;transition:opacity 0.3s ease;white-space:nowrap;`;
      toast.textContent = message;
      player.appendChild(toast);

      // Fade in
      requestAnimationFrame(() => { toast.style.opacity = "1"; });
      // Auto-dismiss
      setTimeout(() => {
        toast.style.opacity = "0";
        setTimeout(() => toast.remove(), 300);
      }, 2000);
    },

    createMenuItem() {
      const item = document.createElement("tp-yt-paper-item");
      item.id = "yt-copy-transcript-item";
      item.setAttribute("role", "menuitem");
      item.setAttribute("tabindex", "-1");
      item.style.cssText = "display:flex;align-items:center;padding:0 16px;min-height:36px;cursor:pointer;font-family:Roboto,Arial,sans-serif;font-size:14px;";

      // Icon
      const iconWrap = document.createElement("div");
      iconWrap.style.cssText = "width:24px;height:24px;min-width:24px;margin-right:16px;display:flex;align-items:center;justify-content:center;";
      const ns = "http://www.w3.org/2000/svg";
      const svg = document.createElementNS(ns, "svg");
      svg.setAttribute("viewBox", "0 0 24 24");
      svg.setAttribute("width", "24");
      svg.setAttribute("height", "24");
      svg.setAttribute("fill", "currentColor");
      const path = document.createElementNS(ns, "path");
      path.setAttribute("d", "M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z");
      svg.appendChild(path);
      iconWrap.appendChild(svg);
      item.appendChild(iconWrap);

      // Label
      const label = document.createElement("span");
      label.style.cssText = "white-space:normal;word-wrap:break-word;";
      label.textContent = "Copy transcript";
      item.appendChild(label);

      item.addEventListener("click", (e) => {
        e.stopPropagation();
        // Close the menu by simulating Escape — keeps YouTube's internal state in sync
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
        this.handleCopyClick(label);
      });

      return item;
    },

    setLabelTemporarily(labelEl, text, resetDelay = 2000) {
      labelEl.textContent = text;
      setTimeout(() => { labelEl.textContent = "Copy transcript"; }, resetDelay);
    },

    async copyAndShowFeedback(cues, labelEl) {
      const text = this.formatCues(cues);
      const ok = await this.writeToClipboard(text);
      if (ok) {
        this.setLabelTemporarily(labelEl, "Copied!");
        this.showToast("Transcript copied!", "success");
      } else {
        this.setLabelTemporarily(labelEl, "Click again to copy", 5000);
      }
    },

    hasCachedTranscript(videoId) {
      return state.TRANSCRIPT_STATE === "ready"
        && state.TRANSCRIPT_CACHE
        && state.TRANSCRIPT_CACHE.videoId === videoId
        && state.TRANSCRIPT_CACHE.cues.length > 0;
    },

    async handleCopyClick(labelEl) {
      const videoId = helpers.getVideoId();
      if (!videoId) return;

      if (this.hasCachedTranscript(videoId)) {
        await this.copyAndShowFeedback(state.TRANSCRIPT_CACHE.cues, labelEl);
        return;
      }

      if (state.TRANSCRIPT_STATE === "loading") return;

      labelEl.textContent = "Loading...";
      state.TRANSCRIPT_STATE = "loading";

      try {
        const result = await getPlayerCaptions();
        // The scrape was dropped on a video change. A fresh scrape may have set
        // the state since, so only clear the "loading" this handler sets.
        if (result.transcriptCues === null) {
          if (state.TRANSCRIPT_STATE === "loading") state.TRANSCRIPT_STATE = "idle";
          return;
        }
        const cues = result.transcriptCues;

        if (helpers.getVideoId() !== videoId) {
          state.TRANSCRIPT_STATE = "idle";
          return;
        }

        if (cues.length === 0) {
          state.TRANSCRIPT_STATE = "error";
          this.setLabelTemporarily(labelEl, "No transcript", 3000);
          this.showToast("No transcript available", "error");
          return;
        }

        await this.copyAndShowFeedback(cues, labelEl);
      } catch (e) {
        if (helpers.getVideoId() !== videoId) {
          state.TRANSCRIPT_STATE = "idle";
          return;
        }
        state.TRANSCRIPT_STATE = "error";
        this.setLabelTemporarily(labelEl, "Error", 3000);
        this.showToast("Failed to load transcript", "error");
      }
    },

    tryInjectIntoVisiblePopup() {
      const popupContainer = document.querySelector("ytd-popup-container");
      if (!popupContainer) return;

      const dropdown = popupContainer.querySelector("tp-yt-iron-dropdown");
      if (!dropdown) return;

      // Check if dropdown is actually visible
      if (dropdown.style.display === "none") return;
      if (dropdown.getAttribute("aria-hidden") === "true") return;

      // Only inject if the video's three-dot button was what opened this popup
      if (!this._isVideoMenuClick) return;

      // Already injected?
      if (dropdown.querySelector("#yt-copy-transcript-item")) return;

      // Find menu items to confirm this is a menu popup (not some other dropdown)
      const menuItems = dropdown.querySelectorAll("ytd-menu-service-item-renderer, ytd-menu-navigation-item-renderer");

      if (menuItems.length === 0) return;

      // Find the list container
      const listbox = dropdown.querySelector("tp-yt-paper-listbox, #items");

      if (!listbox) return;

      listbox.appendChild(this.createMenuItem());
      // YTD-MENU-POPUP-RENDERER has a tight max-height that causes scrollbars
      const popupRenderer = dropdown.querySelector("ytd-menu-popup-renderer");
      if (popupRenderer) {
        popupRenderer.style.maxHeight = "none";
        popupRenderer.style.overflowX = "hidden";
      }
      if (typeof dropdown.refit === "function") dropdown.refit();
    },

    setupMenuClickFlag(retries = 0) {
      const menuBtn = document.querySelector(
        "#actions ytd-menu-renderer > yt-button-shape#button-shape button"
      );
      if (!menuBtn) {
        if (retries < 5) {
          this._menuRetryTimeout = setTimeout(() => this.setupMenuClickFlag(retries + 1), 1000);
        }
        return;
      }
      if (this._menuButtonListeners.has(menuBtn)) return;
      this._menuButtonListeners.add(menuBtn);
      menuBtn.addEventListener("click", () => {
        this._isVideoMenuClick = true;
      });
    },

    setupPopupObserver(retries = 0) {
      if (this._popupObserver) return;

      const popupContainer = document.querySelector("ytd-popup-container");

      if (!popupContainer) {
        if (retries < 5) {
          this._retryTimeout = setTimeout(() => this.setupPopupObserver(retries + 1), 1000);
        }
        return;
      }

      this._popupObserver = new MutationObserver(() => {
        // Reset flag when dropdown closes
        const dropdown = popupContainer.querySelector("tp-yt-iron-dropdown");
        if (dropdown && (dropdown.style.display === "none" || dropdown.getAttribute("aria-hidden") === "true")) {
          this._isVideoMenuClick = false;
        }
        this.tryInjectIntoVisiblePopup();
      });
      // Watch for attribute changes (style, aria-hidden) on the dropdown and subtree changes
      this._popupObserver.observe(popupContainer, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["style", "aria-hidden"],
      });
    },
  };

  const logic = {
    async handleMessage(event) {
      let extension_url = chrome.runtime.getURL("").slice(0, -1);
      if (event.origin !== extension_url) {
        return;
      }

      const data = event.data;
      switch (data.action) {
        case "SEARCH.READY":
          state.YOUTUBE_PLAYER_SEARCH_BUTTON.style.display = "inline";
          break;
        case "SEARCH.CLOSE":
          state.SEARCH_BOX_VISIBILITY = false;
          state.MOUSE_OVER_FRAME = false; // Reset so it actually hides
          render.byState();
          break;
        case "SKIP":
          document.querySelector("video").currentTime = data.payload;

          // show timeline of video
          let el = document.getElementById("movie_player");
          helpers.triggerEvent(el, "mousemove");
          break;
        case "SEARCH.UPDATE_HEIGHT":
          state.SEARCH_IFRAME.style.height = data.payload;
          break;
        case "YT.GET_CAPTION_TRACKS": {
          const requestId = data.requestId;
          try {
            const tracks = await getCaptionTracks(data.payload.url);
            helpers.safePostMessage(event.source,
              {
                action: "YT.GET_CAPTION_TRACKS.RESULT",
                requestId,
                ok: true,
                tracks,
              },
              extension_url,
            );
          } catch (e) {
            helpers.safePostMessage(event.source,
              {
                action: "YT.GET_CAPTION_TRACKS.RESULT",
                requestId,
                ok: false,
                error: e?.message || String(e),
              },
              extension_url,
            );
          }
          break;
        }

        case "YT.GET_PLAYER_CAPTIONS": {
          const requestId = data.requestId;
          try {
            const result = await getPlayerCaptions();
            helpers.safePostMessage(event.source,
              {
                action: "YT.GET_PLAYER_CAPTIONS.RESULT",
                requestId,
                ok: true,
                captions: result.captions,
                transcriptCues: result.transcriptCues,
              },
              extension_url,
            );
          } catch (e) {
            helpers.safePostMessage(event.source,
              {
                action: "YT.GET_PLAYER_CAPTIONS.RESULT",
                requestId,
                ok: false,
                error: e?.message || String(e),
              },
              extension_url,
            );
          }
          break;
        }

        default:
          console.log("UNSUPPORTED ACTION", data);
          break;
      }
    },
  };

  // Extract JSON object that follows a token in a string
  function extractJsonAfter(haystack, token) {
    const i = haystack.indexOf(token);
    if (i === -1) return null;
    let start = haystack.indexOf("{", i);
    if (start === -1) return null;
    let depth = 0;
    let cur = start;
    while (cur < haystack.length) {
      const ch = haystack[cur];
      if (ch === "{") depth++;
      else if (ch === "}") depth--;
      cur++;
      if (depth === 0) break;
    }
    try {
      return JSON.parse(haystack.substring(start, cur));
    } catch (e) {
      return null;
    }
  }

  function extractJsonStringValue(haystack, token) {
    const i = haystack.indexOf(token);
    if (i === -1) return null;
    let cur = i + token.length;
    let out = "";
    while (cur < haystack.length) {
      const ch = haystack[cur++];
      if (ch === "\\") {
        out += ch;
        if (cur < haystack.length) out += haystack[cur++];
        continue;
      }
      if (ch === '"') break;
      out += ch;
    }
    try {
      return JSON.parse('"' + out.replace(/"/g, '\\"') + '"');
    } catch (e) {
      return null;
    }
  }

  function extractPlayerResponse(html) {
    const prObj = extractJsonAfter(html, "ytInitialPlayerResponse");
    if (prObj) return prObj;
    const jsonStr = extractJsonStringValue(html, '"PLAYER_RESPONSE":"');
    if (jsonStr) {
      try {
        return JSON.parse(jsonStr);
      } catch (e) {
        return null;
      }
    }
    return null;
  }

  // Fetch YouTube page HTML and extract caption tracks
  async function getCaptionTracks(url) {
    const res = await fetch(url, { credentials: "include" });
    const html = await res.text();

    const initialPR = extractPlayerResponse(html);
    if (initialPR) {
      const tracks =
        initialPR?.captions?.playerCaptionsTracklistRenderer?.captionTracks ||
        [];
      if (tracks.length > 0) return tracks;
    }

    // Legacy fallback: scrape captionTracks JSON from HTML
    if (html.indexOf("captionTracks") === -1) {
      return [];
    }

    try {
      let startIdx = html.indexOf("captionTracks");
      startIdx = html.indexOf("[", startIdx);
      let curIdx = startIdx + 1;
      let depth = 1;
      while (depth != 0) {
        let curChar = html[curIdx];
        if (curChar == "[") depth += 1;
        else if (curChar == "]") depth -= 1;
        curIdx += 1;
      }
      return JSON.parse(html.substring(startIdx, curIdx));
    } catch (e) {
      return [];
    }
  }

  // Helper to wait for selector with polling
  async function waitForSelector(parent, selector, maxWait = 8000) {
    const start = Date.now();
    while (Date.now() - start < maxWait) {
      const el = parent.querySelectorAll(selector);
      if (el.length > 0) return el;
      await new Promise(r => setTimeout(r, 300));
    }
    return parent.querySelectorAll(selector);
  }

  // Parse a timestamp string like "0:09" or "1:23:45" into milliseconds
  function parseTimestamp(timeText) {
    if (!timeText) return 0;
    const parts = timeText.split(':').map(p => parseInt(p) || 0);
    if (parts.length === 2) return (parts[0] * 60 + parts[1]) * 1000;
    if (parts.length === 3) return (parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000;
    return 0;
  }

  function getElementText(el) {
    return (el?.innerText || el?.textContent || '').trim();
  }

  function getModernSegmentText(seg) {
    const txtEl = seg.querySelector(
      'span.yt-core-attributed-string, span.ytAttributedStringHost, span[role="text"]'
    );
    const directText = getElementText(txtEl);
    if (directText) return directText;

    const lines = getElementText(seg).split(/[\n\r]+/).map(line => line.trim()).filter(Boolean);
    if (lines.length === 0) return '';

    const textLines = lines.filter((line, index) => {
      if (index === 0 && /^\d+:\d+(?::\d+)?$/.test(line)) return false;
      if (/^\d+\s+(?:second|seconds|minute|minutes|hour|hours)$/.test(line)) return false;
      return true;
    });

    return textLines.join(' ').trim();
  }

  // Scrape transcript segments from the old UI (engagement-panel-searchable-transcript)
  // Uses ytd-transcript-segment-renderer elements inside ytd-transcript-renderer.
  async function scrapeOldTranscriptUI(transcriptPanel) {
    const cues = [];
    const segments = await waitForSelector(transcriptPanel, 'ytd-transcript-segment-renderer');

    // Wait for content to load - YouTube lazy loads transcript text
    // (innerText triggers layout reflow, so cache the result)
    const start = Date.now();
    let firstText = '';
    while (Date.now() - start < 5000) {
      firstText = segments.length > 0 ? (segments[0].innerText || '').trim() : '';
      if (firstText) break;
      await new Promise(r => setTimeout(r, 200));
    }

    if (!firstText) return cues;

    for (const seg of segments) {
      const tsEl = seg.querySelector('.segment-timestamp, [class*="timestamp"]');
      const txtEl = seg.querySelector('.segment-text, [class*="text"], yt-formatted-string');

      let timeText = '';
      let text = '';

      if (tsEl && txtEl) {
        timeText = tsEl.innerText.trim();
        text = txtEl.innerText.trim();
      } else {
        // Fallback: parse innerText
        const fullText = seg.innerText.trim();
        const lines = fullText.split(/[\n\r]+/).filter(l => l.trim());

        if (lines.length >= 2) {
          timeText = lines[0].trim();
          text = lines.slice(1).join(' ').trim();
        } else if (lines.length === 1) {
          const match = lines[0].match(/^(\d+:\d+(?::\d+)?)\s*(.*)/);
          if (match) {
            timeText = match[1];
            text = match[2];
          } else {
            text = lines[0];
          }
        }
      }

      if (text) cues.push({ startMs: parseTimestamp(timeText), text });
    }

    return cues;
  }

  // Scrape transcript segments from the modern UI (PAmodern_transcript_view)
  // Uses transcript-segment-view-model elements inside macro-markers-panel-item-view-model.
  async function scrapeModernTranscriptUI(transcriptPanel) {
    const cues = [];
    // The combined panel can spin for over 15s before its segments arrive.
    const segments = await waitForSelector(transcriptPanel, 'transcript-segment-view-model', 20000);

    if (segments.length === 0) return cues;

    // Wait for text to hydrate — YouTube may render empty shells first
    const start = Date.now();
    while (Date.now() - start < 5000) {
      if (getModernSegmentText(segments[0])) break;
      await new Promise(r => setTimeout(r, 200));
    }

    for (const seg of segments) {
      const tsEl = seg.querySelector('.ytwTranscriptSegmentViewModelTimestamp');

      const timeText = getElementText(tsEl);
      const text = getModernSegmentText(seg);

      if (text) cues.push({ startMs: parseTimestamp(timeText), text });
    }

    return cues;
  }

  function isExpandedPanel(panel) {
    return panel?.getAttribute('visibility') === 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED';
  }

  function getExpandedPanels() {
    return Array.from(document.querySelectorAll('ytd-engagement-panel-section-list-renderer'))
      .filter(isExpandedPanel);
  }

  function getTranscriptPanelKind(panel) {
    if (!panel) return null;

    if (
      panel.querySelector('transcript-segment-view-model')
      || panel.querySelector('ytd-transcript-search-panel-renderer')
      || panel.getAttribute('target-id') === 'PAmodern_transcript_view'
    ) {
      return 'modern';
    }

    if (
      panel.querySelector('ytd-transcript-segment-renderer')
      || panel.querySelector('ytd-transcript-renderer')
      || panel.getAttribute('target-id') === 'engagement-panel-searchable-transcript'
    ) {
      return 'old';
    }

    return null;
  }

  function findExpandedTranscriptPanel(expandedPanels = getExpandedPanels()) {

    let bestMatch = null;

    for (const panel of expandedPanels) {
      const kind = getTranscriptPanelKind(panel);
      if (!kind) continue;

      if (panel.querySelector('transcript-segment-view-model, ytd-transcript-segment-renderer')) {
        return { panel, kind };
      }

      if (!bestMatch) {
        bestMatch = { panel, kind };
      }
    }

    return bestMatch;
  }

  function hidePanelForScraping(panel) {
    const previousStyle = {
      opacity: panel.style.opacity,
      pointerEvents: panel.style.pointerEvents,
      position: panel.style.position,
      top: panel.style.top,
      left: panel.style.left,
    };

    panel.style.opacity = '0';
    panel.style.pointerEvents = 'none';
    panel.style.position = 'fixed';
    panel.style.top = '0';
    panel.style.left = '0';

    return () => {
      panel.style.opacity = previousStyle.opacity;
      panel.style.pointerEvents = previousStyle.pointerEvents;
      panel.style.position = previousStyle.position;
      panel.style.top = previousStyle.top;
      panel.style.left = previousStyle.left;
    };
  }

  // The standalone modern panel (PAmodern_transcript_view) gets its header,
  // close button included, only from its content request, so while that
  // request is slow or failed it has no close button. YouTube's own
  // visibility action still closes it and restores the page layout; setting
  // the visibility attribute directly would leave the layout in panel mode.
  function closePanel(panel) {
    const closeBtn = panel.querySelector('#visibility-button button');
    if (closeBtn) {
      closeBtn.click();
      return true;
    }

    const targetId = panel.getAttribute('target-id');
    if (!targetId) return false;

    const detail = {
      actionName: 'yt-change-engagement-panel-visibility-action',
      args: [{
        changeEngagementPanelVisibilityAction: {
          targetId,
          visibility: 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN',
        },
      }],
      optionalAction: false,
      returnValue: [],
    };
    // Firefox hides a content script's objects from page code unless cloned
    // into the page.
    panel.dispatchEvent(new CustomEvent('yt-action', {
      bubbles: true,
      composed: true,
      detail: typeof cloneInto === 'function' ? cloneInto(detail, document.defaultView) : detail,
    }));
    return true;
  }

  function waitForDomMatch(findMatch, maxWait) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (result) => {
        if (done) return;
        done = true;
        observer.disconnect();
        clearTimeout(timeoutId);
        resolve(result);
      };

      const observer = new MutationObserver(() => {
        const match = findMatch();
        if (match) finish(match);
      });
      observer.observe(document.body, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['visibility'],
      });

      const timeoutId = setTimeout(() => finish(findMatch()), maxWait);
    });
  }

  // Scrape transcript from DOM (content script can access DOM directly)
  async function scrapeTranscriptFromDOM() {
    // Only a panel that expanded after our click is ours to hide and close:
    // a panel the user already had open must stay open.
    let openedPanel = null;
    let restoreHiddenPanel = null;

    try {
      // Find transcript button (structural selector, language-agnostic)
      const transcriptBtn = document.querySelector('ytd-video-description-transcript-section-renderer button');
      if (!transcriptBtn) return [];

      const expandedBefore = new Set(getExpandedPanels());
      let transcriptPanel = findExpandedTranscriptPanel();

      if (!transcriptPanel) {
        const panelPromise = waitForDomMatch(() => {
          // A panel the transcript button expanded is the transcript panel
          // even before it shows any transcript markup: YouTube's combined
          // "In this video" panel (Chapters/Transcript chips) has no
          // target-id and only a spinner until its segments load. The old
          // panel is recognisable by target-id; anything else the button
          // opens renders modern segments.
          const expandedPanels = getExpandedPanels();
          const expandedPanel = expandedPanels.find((panel) => !expandedBefore.has(panel));
          if (expandedPanel) {
            return { panel: expandedPanel, kind: getTranscriptPanelKind(expandedPanel) || 'modern' };
          }
          // YouTube may instead reuse an already-expanded wrapper, which only
          // transcript markup identifies.
          return findExpandedTranscriptPanel(expandedPanels);
        }, 10000);
        transcriptBtn.click();
        transcriptPanel = await panelPromise;
      }
      if (!transcriptPanel) return [];

      const { panel, kind } = transcriptPanel;
      if (!expandedBefore.has(panel)) {
        openedPanel = panel;
        restoreHiddenPanel = hidePanelForScraping(panel);
      }

      return kind === 'modern'
        ? await scrapeModernTranscriptUI(panel)
        : await scrapeOldTranscriptUI(panel);
    } finally {
      // Close before un-hiding, so the panel never flashes into view.
      if (openedPanel && closePanel(openedPanel)) {
        await new Promise(r => setTimeout(r, 300));
      }
      if (restoreHiddenPanel) restoreHiddenPanel();
    }
  }

  function cacheTranscript(videoId, cues) {
    if (videoId && helpers.getVideoId() === videoId) {
      state.TRANSCRIPT_CACHE = { videoId, cues };
      state.TRANSCRIPT_STATE = "ready";
    }
  }

  // Overlapping callers (the search UI and "Copy transcript") share one
  // scrape. A second scrape could click the transcript button again, and the
  // first one's cleanup could close the panel under it. A scrape dropped on
  // a video change keeps running, so it can still overlap the next one.
  let pendingScrape = null;

  async function getPlayerCaptions() {
    const videoId = helpers.getVideoId();

    if (copyTranscript.hasCachedTranscript(videoId)) {
      return { captions: [], transcriptCues: state.TRANSCRIPT_CACHE.cues };
    }

    if (pendingScrape?.videoId !== videoId) {
      const promise = scrapeTranscriptFromDOM()
        .then((cues) => {
          // setup() drops the scrape on a video change; one that outlives a
          // visit to another video may have read that video's panel. Its
          // callers get null rather than cues.
          if (pendingScrape?.promise !== promise) return null;
          if (cues.length === 0) {
            console.warn('[YT-Search] No transcript found. The video may not have captions.');
          } else {
            cacheTranscript(videoId, cues);
          }
          return cues;
        })
        .finally(() => {
          if (pendingScrape?.promise === promise) pendingScrape = null;
        });
      pendingScrape = { videoId, promise };
    }

    const transcriptCues = await pendingScrape.promise;
    return { captions: [], transcriptCues };
  }

  function setup(url) {
    // Reset transcript state when video changes
    const newVideoId = helpers.getVideoId();
    const videoChanged = newVideoId !== state.CURRENT_VIDEO_ID;
    if (videoChanged) {
      state.CURRENT_VIDEO_ID = newVideoId;
      state.TRANSCRIPT_STATE = "idle";
      state.TRANSCRIPT_CACHE = null;
      // A scrape still running for the previous visit to a video would
      // return what that page showed, so a return visit starts its own.
      pendingScrape = null;
    }
    copyTranscript.cleanup();

    // Keep the existing iframe (and its open/closed state) on same-video URL
    // rewrites — YouTube often normalizes query params in place, and
    // replacing the iframe would reset the search UI. Compare against the
    // video the iframe was actually built for (not videoChanged): when a
    // video change hits the controls-not-ready retry path, CURRENT_VIDEO_ID
    // is already updated but the iframe still belongs to the previous video.
    const keepIframe =
      helpers.isVideoURL(url) &&
      newVideoId === state.IFRAME_VIDEO_ID &&
      !!document.getElementById(state.IFRAME_ID);
    if (!keepIframe) {
      state.SEARCH_BOX_VISIBILITY = false;
      state.MOUSE_OVER_FRAME = false;
    }

    if (!helpers.isVideoURL(url)) {
      return;
    }

    // YouTube's newer player layouts ("delhi" experiment) don't always nest
    // the player under #container, so fall back to the canonical player id.
    state.YOUTUBE_PLAYER =
      document.querySelector("#container .html5-video-player") ||
      document.querySelector("#movie_player.html5-video-player");
    // Wait until the control bar exists too — the player element can appear
    // before its controls are rendered.
    const rightControls =
      state.YOUTUBE_PLAYER &&
      state.YOUTUBE_PLAYER.querySelector(".ytp-right-controls");
    if (state.YOUTUBE_PLAYER && rightControls) {
      addOrUpdateSearchButton(rightControls);
      if (!keepIframe) {
        addOrUpdateSearchInput(url);
      }
      copyTranscript.setupPopupObserver();
      copyTranscript.setupMenuClickFlag();
    } else {
      setTimeout(() => setup(window.location.href), 2000);
    }
  }

  function addOrUpdateSearchInput(url) {
    state.SEARCH_IFRAME = render.iframe();
    state.SEARCH_IFRAME.src =
      chrome.runtime.getURL("src/app/index.html") +
      "?url=" +
      encodeURIComponent(url);
    state.IFRAME_VIDEO_ID = helpers.getVideoId();

    if (!document.getElementById(state.IFRAME_ID)) {
      state.YOUTUBE_PLAYER.appendChild(state.SEARCH_IFRAME);
    } else {
      document.getElementById(state.IFRAME_ID).replaceWith(state.SEARCH_IFRAME);
    }
  }

  function addOrUpdateSearchButton(rightControls) {
    // render.searchButton() returns the existing button when one is present.
    state.YOUTUBE_PLAYER_SEARCH_BUTTON = render.searchButton();
    // YouTube's newer player layouts nest the buttons in wrapper divs; a
    // button placed directly in .ytp-right-controls stays invisible there.
    // The wrapper can render after the controls bar, so re-check the intended
    // parent on every call and (re)insert the button when it isn't there yet.
    state.YOUTUBE_RIGHT_CONTROLS =
      rightControls.querySelector(".ytp-right-controls-left") || rightControls;
    if (
      state.YOUTUBE_PLAYER_SEARCH_BUTTON.parentElement !==
      state.YOUTUBE_RIGHT_CONTROLS
    ) {
      state.YOUTUBE_RIGHT_CONTROLS.insertBefore(
        state.YOUTUBE_PLAYER_SEARCH_BUTTON,
        state.YOUTUBE_RIGHT_CONTROLS.firstChild,
      );
    }
  }

  helpers.onUrlChange(setup);
  window.addEventListener("message", logic.handleMessage);

  chrome.runtime.onMessage.addListener((data) => {
    if (data == "toggle-search-input") {
      render.toggleSearchInputVisibility();
    }
  });
})();
