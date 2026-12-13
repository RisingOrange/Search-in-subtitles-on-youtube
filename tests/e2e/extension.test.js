const { describe, it, before, after } = require("node:test");
const assert = require("node:assert");
const {
  TEST_VIDEO,
  TEST_VIDEO_MODERN_UI,
  buildExtension,
  launchFirefoxWithExtension,
  openYouTubeVideo,
  waitForElement,
  waitForVisible,
  revealPlayerControls,
  ensureSearchIframeOpen,
  switchToExtensionIframe,
  switchToMainPage,
  saveDiagnostics,
  searchInIframe,
  injectCopyTranscriptMenuItem,
  ensureWatchPageHydrated,
  openVideoMenu,
} = require("./helpers");

describe("YouTube Subtitle Search Extension", { timeout: 600000 }, () => {
  let driver;
  let skipReason = null;

  function skipIfBotBlocked(ctx) {
    if (skipReason) {
      ctx.skip(`${skipReason} — skipping (not an extension bug)`);
    }
  }

  async function getTranscriptPanelState() {
    return driver.executeScript(`
      const expandedPanels = [...document.querySelectorAll('ytd-engagement-panel-section-list-renderer')]
        .filter((panel) => panel.getAttribute('visibility') === 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED');

      // The extension hides panels it scrapes with opacity 0, so only count
      // a transcript panel the user can see.
      const transcriptPanels = expandedPanels.filter((panel) => panel.style.opacity !== '0').filter((panel) =>
        panel.hasAttribute('data-e2e-transcript-panel')
        || panel.querySelector('transcript-segment-view-model, ytd-transcript-segment-renderer')
        || panel.querySelector('ytd-transcript-search-panel-renderer, ytd-transcript-renderer')
        || panel.getAttribute('target-id') === 'PAmodern_transcript_view'
        || panel.getAttribute('target-id') === 'engagement-panel-searchable-transcript'
      );

      return {
        expandedPanelCount: expandedPanels.length,
        transcriptPanelCount: transcriptPanels.length,
        transcriptPanelSummaries: transcriptPanels.map((panel) => ({
          targetId: panel.getAttribute('target-id'),
          textSample: (panel.innerText || '').trim().slice(0, 120),
        })),
      };
    `);
  }

  async function openTranscriptPanelFromPage() {
    return driver.executeScript(`
      return new Promise(async (resolve) => {
        try {
          const btn = document.querySelector('ytd-video-description-transcript-section-renderer button');
          if (!btn) {
            resolve({ ok: false, error: 'no transcript button' });
            return;
          }

          btn.scrollIntoView({ block: 'center' });
          await new Promise((r) => setTimeout(r, 500));

          const isExpanded = (panel) =>
            panel.getAttribute('visibility') === 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED';
          const expandedBefore = new Set(
            [...document.querySelectorAll('ytd-engagement-panel-section-list-renderer')].filter(isExpanded)
          );

          btn.click();

          const start = Date.now();
          while (Date.now() - start < 15000) {
            const expandedPanels = [...document.querySelectorAll('ytd-engagement-panel-section-list-renderer')]
              .filter(isExpanded);

            // YouTube's combined "In this video" panel has no target-id and
            // shows only a spinner until its segments load (sometimes for
            // over 15s), so recognise it as the panel our click expanded.
            const openedPanel = expandedPanels.find((panel) => !expandedBefore.has(panel));
            if (openedPanel) openedPanel.setAttribute('data-e2e-transcript-panel', '');

            const transcriptPanel = openedPanel || expandedPanels.find((panel) =>
              panel.querySelector('transcript-segment-view-model, ytd-transcript-segment-renderer')
              || panel.querySelector('ytd-transcript-search-panel-renderer, ytd-transcript-renderer')
              || panel.getAttribute('target-id') === 'PAmodern_transcript_view'
              || panel.getAttribute('target-id') === 'engagement-panel-searchable-transcript'
            );

            if (transcriptPanel) {
              resolve({
                ok: true,
                targetId: transcriptPanel.getAttribute('target-id'),
                expandedPanelCount: expandedPanels.length,
                beforeExpanded: expandedBefore.size,
              });
              return;
            }

            await new Promise((r) => setTimeout(r, 250));
          }

          resolve({ ok: false, error: 'transcript panel did not open' });
        } catch (error) {
          resolve({ ok: false, error: error.message });
        }
      });
    `);
  }

  // Delay (or, with null, stall) the page's fetch of the transcript panel
  // contents, to reproduce YouTube's occasionally slow transcript loading.
  // Install at most once per page load.
  async function delayTranscriptPanelRequests(delayMs) {
    await driver.executeScript(`
      const delayMs = arguments[0];
      const originalFetch = window.fetch;
      window.__e2eTranscriptPanelRequests = 0;
      window.fetch = function (input, init) {
        if (String((input && input.url) || input).includes('/youtubei/v1/get_panel')) {
          window.__e2eTranscriptPanelRequests++;
          if (delayMs === null) return new Promise(() => {});
          return new Promise((r) => setTimeout(r, delayMs)).then(() => originalFetch.call(window, input, init));
        }
        return originalFetch.call(window, input, init);
      };
    `, delayMs);
  }

  // Ask the content script for the transcript the way the search UI does.
  // This goes through the real scraper: the search tests replace
  // Utilities.getSubtitles with a mock, but not the bridge call beneath it.
  async function requestTranscriptFromExtension() {
    await switchToExtensionIframe(driver);
    try {
      await driver.manage().setTimeouts({ script: 60000 });
      return await driver.executeAsyncScript(`
        const done = arguments[arguments.length - 1];
        Utilities._bridgeCall("YT.GET_PLAYER_CAPTIONS", {}, Utilities.SUBTITLES_TIMEOUT_MS).then(
          (data) => done({ cueCount: (data.transcriptCues || []).length }),
          (error) => done({ error: String(error) })
        );
      `);
    } finally {
      await switchToMainPage(driver);
    }
  }

  before(async () => {
    const extensionPath = buildExtension();
    driver = await launchFirefoxWithExtension(extensionPath);
    await openYouTubeVideo(driver, TEST_VIDEO.url);
    if (driver._botChallengeDetected) {
      skipReason = "YouTube bot challenge detected";
      await saveDiagnostics(driver, "00-bot-challenge-primary");
    } else if (driver._navigationTimedOut) {
      skipReason = "YouTube navigation timed out";
      await saveDiagnostics(driver, "00-navigation-timeout-primary");
    }
  });

  after(async () => {
    if (driver) {
      await driver.quit().catch(() => {});
    }
  });

  it("should inject the search button into YouTube player controls", async (t) => {
    skipIfBotBlocked(t);
    try {
      const searchBtn = await waitForElement(driver, "#subtitle-search-button", 20000);
      assert.ok(searchBtn, "Search button element should exist");

      // Verify it's inside the player controls area
      const parent = await driver.executeScript(`
        const btn = document.querySelector('#subtitle-search-button');
        if (!btn) return null;
        // Walk up to check it's inside the right controls area
        let el = btn.parentElement;
        while (el) {
          if (el.classList.contains('ytp-right-controls') || el.id === 'movie_player') return el.className;
          el = el.parentElement;
        }
        return null;
      `);
      assert.ok(parent, "Search button should be inside the player controls hierarchy");
    } catch (e) {
      await saveDiagnostics(driver, "01-search-button-injection");
      throw e;
    }
  });

  it("should not open the transcript panel on page load", async (t) => {
    skipIfBotBlocked(t);
    try {
      await switchToMainPage(driver);
      await driver.sleep(3000);
      const transcriptState = await getTranscriptPanelState();

      assert.strictEqual(
        transcriptState.transcriptPanelCount,
        0,
        `Transcript panel should stay closed until user action, got: ${JSON.stringify(transcriptState)}`
      );
    } catch (e) {
      await saveDiagnostics(driver, "01a-no-transcript-on-load");
      throw e;
    }
  });

  it("should open the search iframe when the search button is clicked", async (t) => {
    skipIfBotBlocked(t);
    try {
      await switchToMainPage(driver);
      await revealPlayerControls(driver);

      const searchBtn = await waitForVisible(driver, "#subtitle-search-button", 10000);
      await searchBtn.click();

      // Wait for iframe to become visible
      const iframe = await waitForVisible(driver, "#YTSEARCH_IFRAME", 15000);

      // Verify display is not "none"
      const display = await iframe.getCssValue("display");
      assert.notStrictEqual(display, "none", "Iframe should not have display:none after clicking search button");

      // Verify src is non-empty (iframe actually loaded something)
      const src = await iframe.getAttribute("src");
      assert.ok(src && src.length > 0, `Iframe should have a non-empty src, got: "${src}"`);
      assert.ok(
        src.includes("app/index.html"),
        `Iframe src should reference the extension's app/index.html, got: "${src}"`
      );
    } catch (e) {
      await saveDiagnostics(driver, "02-search-iframe-opens");
      throw e;
    }
  });

  it("should not open the transcript panel when only opening search UI", async (t) => {
    skipIfBotBlocked(t);
    try {
      await switchToMainPage(driver);
      const iframeAlreadyVisible = await driver.executeScript(`
        const iframe = document.getElementById('YTSEARCH_IFRAME');
        return !!(
          iframe &&
          iframe.offsetWidth > 0 &&
          iframe.offsetHeight > 0 &&
          getComputedStyle(iframe).display !== 'none' &&
          getComputedStyle(iframe).visibility !== 'hidden'
        );
      `);

      if (!iframeAlreadyVisible) {
        await revealPlayerControls(driver);
        const searchBtn = await waitForVisible(driver, "#subtitle-search-button", 10000);
        await searchBtn.click();
        await waitForVisible(driver, "#YTSEARCH_IFRAME", 15000);
      }
      await driver.sleep(1500);

      const transcriptState = await getTranscriptPanelState();

      assert.strictEqual(
        transcriptState.transcriptPanelCount,
        0,
        `Opening search UI should not open transcript panel, got: ${JSON.stringify(transcriptState)}`
      );
    } catch (e) {
      await saveDiagnostics(driver, "02a-no-transcript-on-search-open");
      throw e;
    }
  });

  it("should return search results when typing a known subtitle word", async (t) => {
    skipIfBotBlocked(t);
    try {
      const results = await searchInIframe(driver, TEST_VIDEO.searchTerm);

      assert.ok(results.length > 0, "Should have at least one search result");

      const firstResultText = await results[0].getText();
      assert.ok(
        firstResultText.trim().length > 0,
        `First search result should have non-empty text, got: "${firstResultText}"`
      );

      await switchToMainPage(driver);
    } catch (e) {
      try { await switchToMainPage(driver); } catch { /* ignore */ }
      await saveDiagnostics(driver, "03-search-results");
      throw e;
    }
  });

  it("should seek the video when clicking a search result", async (t) => {
    skipIfBotBlocked(t);
    try {
      // Record current video time
      const timeBefore = await driver.executeScript(
        "return document.querySelector('video')?.currentTime || 0"
      );

      const results = await searchInIframe(driver, TEST_VIDEO.searchTerm);
      await results[0].click();

      // Switch back to main page to check video time
      await switchToMainPage(driver);

      // Wait for currentTime to change (the click sends a SKIP message to seek)
      await driver.wait(async () => {
        const timeAfter = await driver.executeScript(
          "return document.querySelector('video')?.currentTime || 0"
        );
        return Math.abs(timeAfter - timeBefore) > 1;
      }, 10000, "Video currentTime did not change after clicking search result");
    } catch (e) {
      try { await switchToMainPage(driver); } catch { /* ignore */ }
      await saveDiagnostics(driver, "04-seek-on-click");
      throw e;
    }
  });

  // NOTE: this verifies the Copy-transcript item RENDERS correctly inside
  // YouTube's real popup DOM. It does not verify the extension's own
  // auto-injection: a WebDriver click never sets off the extension's
  // popup-observer path (confirmed headed and headless — only a genuine human
  // click does, verified manually), and the fallback below uses a test-side
  // reimplementation of the injection. Real auto-injection coverage is manual.
  it("should render a 'Copy transcript' item correctly in the three-dot menu", async (t) => {
    skipIfBotBlocked(t);
    try {
      // Make sure we're on the main page
      await switchToMainPage(driver);

      // This test needs the below-player page content. Hydration reliably
      // completes within ~23s (we wait 60s + a reload), so a miss here is a
      // real anomaly worth failing on, not headless noise.
      if (!(await ensureWatchPageHydrated(driver))) {
        await saveDiagnostics(driver, "05-skeleton-page");
        assert.fail("YouTube watch page failed to hydrate within the wait + reload budget");
      }

      // Close the search iframe first (if open) so it doesn't block clicks
      await driver.executeScript(`
        const iframe = document.getElementById('YTSEARCH_IFRAME');
        if (iframe) iframe.style.display = 'none';
      `);
      await driver.sleep(300);

      const popupOpen = await openVideoMenu(driver);
      if (!popupOpen) {
        // Opening the three-dot menu is pure YouTube machinery (the extension
        // only reacts after the dropdown appears). Some headless sessions get
        // an arm where the button is inert across all click strategies —
        // environment noise, same category as bot challenges.
        await saveDiagnostics(driver, "05-menu-inert");
        t.skip("YouTube's own three-dot menu did not open this session — not an extension bug");
        return;
      }

      // A WebDriver click doesn't trigger the extension's auto-injection, so
      // inject the item ourselves to verify it renders correctly in YouTube's
      // popup. (If a future change makes auto-injection WebDriver-reachable,
      // this becomes a no-op and the item will already be present.)
      const autoInjected = await driver.executeScript(
        "return !!document.querySelector('#yt-copy-transcript-item')"
      );
      if (!autoInjected) {
        await injectCopyTranscriptMenuItem(driver);
      }

      const copyItem = await waitForElement(
        driver,
        "#yt-copy-transcript-item",
        5000
      );
      assert.ok(copyItem, "Copy transcript menu item should be injected");

      const isDisplayed = await copyItem.isDisplayed();
      assert.ok(isDisplayed, "Copy transcript menu item should be visible");

      // Verify it has the expected label text
      const text = await copyItem.getText();
      assert.ok(
        text.toLowerCase().includes("copy transcript"),
        `Menu item should contain "Copy transcript", got: "${text}"`
      );

      // Close the menu by pressing Escape
      await driver.executeScript(
        'document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))'
      );
    } catch (e) {
      await saveDiagnostics(driver, "05-copy-transcript-menu");
      throw e;
    }
  });

  // Runs before the already-open-panel test below, which fills the
  // extension's transcript cache: with a cached transcript nothing is scraped.
  it("should close the transcript panel it opened when the transcript never loads", async (t) => {
    skipIfBotBlocked(t);
    try {
      await switchToMainPage(driver);

      if (!(await ensureWatchPageHydrated(driver))) {
        await saveDiagnostics(driver, "06-skeleton-page");
        assert.fail("YouTube watch page failed to hydrate within the wait + reload budget");
      }

      const stateBefore = await getTranscriptPanelState();
      await delayTranscriptPanelRequests(null);
      await driver.executeScript(`
        const expandedPanels = () => [...document.querySelectorAll('ytd-engagement-panel-section-list-renderer')]
          .filter((panel) => panel.getAttribute('visibility') === 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED');
        const expandedBefore = new Set(expandedPanels());
        window.__e2ePanelExpanded = false;
        window.__e2ePanelObserver = new MutationObserver(() => {
          if (expandedPanels().some((panel) => !expandedBefore.has(panel))) window.__e2ePanelExpanded = true;
        });
        window.__e2ePanelObserver.observe(document.body, {
          subtree: true, childList: true, attributes: true, attributeFilter: ['visibility'],
        });
      `);
      const result = await requestTranscriptFromExtension();
      assert.ok(!result.error, `Transcript request failed: ${result.error}`);
      assert.strictEqual(result.cueCount, 0, "No cues expected while the transcript request is stalled");

      const [stalledRequests, panelExpanded] = await driver.executeScript(`
        window.__e2ePanelObserver.disconnect();
        return [window.__e2eTranscriptPanelRequests, window.__e2ePanelExpanded];
      `);
      assert.ok(stalledRequests > 0, "The extension should have requested the transcript panel");
      assert.ok(panelExpanded, "The extension should have expanded a panel");

      const stateAfter = await getTranscriptPanelState();
      assert.strictEqual(
        stateAfter.expandedPanelCount,
        stateBefore.expandedPanelCount,
        `The panel the extension opened should be closed again, before: ${JSON.stringify(stateBefore)}, after: ${JSON.stringify(stateAfter)}`
      );
    } catch (e) {
      await saveDiagnostics(driver, "06-close-stalled-transcript-panel");
      throw e;
    }
  });

  it("should leave an already open, still loading transcript panel open when scraping it", async (t) => {
    skipIfBotBlocked(t);
    try {
      await switchToMainPage(driver);
      // Reload to drop the previous test's stalled request and fetch wrapper.
      await openYouTubeVideo(driver, TEST_VIDEO.url);
      if (driver._botChallengeDetected || driver._navigationTimedOut) {
        t.skip("YouTube blocked or timed out reloading the video — not an extension bug");
        return;
      }

      if (!(await ensureWatchPageHydrated(driver))) {
        await saveDiagnostics(driver, "07-skeleton-page");
        assert.fail("YouTube watch page failed to hydrate within the wait + reload budget");
      }

      // Open the search UI first: opening it takes seconds, and the scrape
      // must start while the user's panel is still loading.
      await ensureSearchIframeOpen(driver);

      // The extension gives a panel it didn't open 10s to show transcript
      // markup; the delay plus YouTube's own latency must fit inside that.
      await delayTranscriptPanelRequests(4000);
      const openResult = await openTranscriptPanelFromPage();
      assert.ok(openResult.ok, `Failed to open transcript panel: ${openResult.error}`);

      // Otherwise the extension would just find a loaded transcript panel,
      // and this test would not exercise the loading case at all.
      const [delayedRequests, stillLoading] = await driver.executeScript(`
        const panel = document.querySelector('[data-e2e-transcript-panel]');
        return [
          window.__e2eTranscriptPanelRequests,
          !!panel && !panel.querySelector('transcript-segment-view-model, ytd-transcript-segment-renderer'),
        ];
      `);
      assert.ok(delayedRequests > 0, "Opening the panel should have requested its contents");
      assert.ok(stillLoading, "The panel should still be loading when the extension scrapes it");

      const result = await requestTranscriptFromExtension();
      assert.ok(!result.error, `Transcript request failed: ${result.error}`);
      assert.ok(result.cueCount > 0, `Expected transcript cues once the panel loads, got: ${JSON.stringify(result)}`);

      const stateAfter = await getTranscriptPanelState();
      assert.strictEqual(
        stateAfter.transcriptPanelCount,
        1,
        `The user's transcript panel should stay open and visible, got: ${JSON.stringify(stateAfter)}`
      );
    } catch (e) {
      await saveDiagnostics(driver, "07-keep-user-transcript-panel");
      throw e;
    }
  });
});

// YouTube has two transcript segment UIs:
// - Old: ytd-transcript-segment-renderer elements in the legacy transcript panel
// - Modern: transcript-segment-view-model elements, sometimes wrapped in
//   PAmodern_transcript_view and sometimes in an expanded panel with no target-id
//
// The search tests in the first suite use mock subtitles. Only its last two tests run the
// extension's real scraper, and they assert panel handling rather than the scraped text.
//
// This suite tests real DOM scraping against the modern transcript panel, which (unlike the
// old panel) reliably renders content in headless Firefox. It verifies the extension's
// selectors (.ytwTranscriptSegmentViewModelTimestamp plus YouTube's attributed-string
// text spans) can extract timestamps and text from the actual YouTube DOM.
describe("Modern Transcript UI", { timeout: 600000 }, () => {
  let driver;
  let skipReason = null;

  function skipIfBotBlocked(ctx) {
    if (skipReason) {
      ctx.skip(`${skipReason} — skipping (not an extension bug)`);
    }
  }

  before(async () => {
    const extensionPath = buildExtension();
    driver = await launchFirefoxWithExtension(extensionPath);
    await openYouTubeVideo(driver, TEST_VIDEO_MODERN_UI.url);
    if (driver._botChallengeDetected) {
      skipReason = "YouTube bot challenge detected";
      await saveDiagnostics(driver, "10-bot-challenge-modern");
    } else if (driver._navigationTimedOut) {
      skipReason = "YouTube navigation timed out";
      await saveDiagnostics(driver, "10-navigation-timeout-modern");
    }
  });

  after(async () => {
    if (driver) {
      await driver.quit().catch(() => {});
    }
  });

  // This test exercises the actual transcript DOM scraping (no mocks) by:
  // 1. Expanding the video description
  // 2. Clicking "Show transcript" to open the panel
  // 3. Verifying transcript-segment-view-model elements render with timestamps + text
  // 4. Scraping using the same CSS selectors the extension uses
  //
  // Asserts that the modern transcript segment UI is used, regardless of the
  // specific wrapper panel target-id that YouTube serves for that video.
  it("should scrape transcript cues from the modern transcript panel", async (t) => {
    skipIfBotBlocked(t);
    try {
      await driver.sleep(2000);

      // The transcript button lives in the video description, which needs
      // the watch page hydrated. Hydration reliably completes within ~23s
      // (we wait 60s + a reload), so a miss here is worth failing on.
      if (!(await ensureWatchPageHydrated(driver))) {
        await saveDiagnostics(driver, "11-skeleton-page");
        assert.fail("YouTube watch page failed to hydrate within the wait + reload budget");
      }

      // Scroll down and expand description to reveal the "Show transcript" button
      await driver.executeScript(`
        const desc = document.querySelector('#description-inline-expander, #meta #description');
        if (desc) desc.scrollIntoView({ block: 'center' });
      `);
      await driver.sleep(1000);

      // Click the expand trigger — YouTube uses different elements across layouts
      await driver.executeScript(`
        // Try the tp-yt-paper-button#expand first, then the #snippet area as a click target
        const expandBtn = document.querySelector('tp-yt-paper-button#expand')
          || document.querySelector('#description-inline-expander #expand')
          || document.querySelector('#snippet');
        if (expandBtn) expandBtn.click();
      `);
      await driver.sleep(1500);

      // Finding the panel and waiting for its segments can take ~36s.
      await driver.manage().setTimeouts({ script: 60000 });
      const result = await driver.executeScript(`
        return new Promise(async (resolve) => {
          try {
            const btn = document.querySelector('ytd-video-description-transcript-section-renderer button');
            if (!btn) { resolve({ error: 'no transcript button found (description may not be expanded)' }); return; }

            btn.scrollIntoView({ block: 'center' });
            await new Promise(r => setTimeout(r, 500));

            const getExpandedPanels = () => [...document.querySelectorAll('ytd-engagement-panel-section-list-renderer')]
              .filter((panel) => panel.getAttribute('visibility') === 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED');
            const expandedBefore = new Set(getExpandedPanels());

            btn.click();

            // YouTube's combined "In this video" panel has no target-id and
            // shows only a spinner until its segments load, so the panel our
            // click expanded is the transcript panel even without markup.
            let panel = null;
            const findStart = Date.now();
            while (!panel && Date.now() - findStart < 10000) {
              const expandedPanels = getExpandedPanels();
              panel = expandedPanels.find((candidate) => !expandedBefore.has(candidate))
                || expandedPanels.find((candidate) =>
                  candidate.querySelector('transcript-segment-view-model, ytd-transcript-segment-renderer')
                  || candidate.querySelector('ytd-transcript-search-panel-renderer, ytd-transcript-renderer')
                  || candidate.getAttribute('target-id') === 'PAmodern_transcript_view'
                  || candidate.getAttribute('target-id') === 'engagement-panel-searchable-transcript'
                );
              if (!panel) await new Promise(r => setTimeout(r, 300));
            }
            if (!panel) {
              // Collect diagnostics about all panels
              const allPanels = [...document.querySelectorAll('ytd-engagement-panel-section-list-renderer')].map(p => ({
                id: p.getAttribute('target-id'),
                vis: p.getAttribute('visibility'),
              }));
              resolve({ error: 'no transcript panel opened. Panels: ' + JSON.stringify(allPanels) });
              return;
            }
            const getElementText = (el) => (el?.innerText || el?.textContent || '').trim();
            const getModernSegmentText = (seg) => {
              const txtEl = seg.querySelector(
                'span.yt-core-attributed-string, span.ytAttributedStringHost, span[role="text"]'
              );
              const directText = getElementText(txtEl);
              if (directText) return directText;

              const lines = getElementText(seg).split(/[\\n\\r]+/).map(line => line.trim()).filter(Boolean);
              if (lines.length === 0) return '';

              const textLines = lines.filter((line, index) => {
                if (index === 0 && /^\\d+:\\d+(?::\\d+)?$/.test(line)) return false;
                if (/^\\d+\\s+(?:second|seconds|minute|minutes|hour|hours)$/.test(line)) return false;
                return true;
              });

              return textLines.join(' ').trim();
            };

            // A loading panel carries no other markup, so the segments that
            // render decide the panel type. This waits longer than the
            // extension's 12s because it checks selectors, not load time.
            let segments = [];
            let panelType = null;
            const start = Date.now();
            while (Date.now() - start < 20000) {
              segments = panel.querySelectorAll('transcript-segment-view-model');
              if (segments.length > 0) { panelType = 'modern'; break; }
              segments = panel.querySelectorAll('ytd-transcript-segment-renderer');
              if (segments.length > 0) { panelType = 'old'; break; }
              await new Promise(r => setTimeout(r, 300));
            }

            if (!panelType) {
              resolve({ error: 'no transcript segments rendered in panel ' + panel.getAttribute('target-id') + ' within 20s' });
              return;
            }

            // Wait for text to hydrate (same as production code)
            const textSelector = panelType === 'modern'
              ? 'span.yt-core-attributed-string, span.ytAttributedStringHost, span[role="text"]'
              : '.segment-text, [class*="text"], yt-formatted-string';
            const hydrateStart = Date.now();
            while (Date.now() - hydrateStart < 5000) {
              const text = panelType === 'modern'
                ? getModernSegmentText(segments[0])
                : getElementText(segments[0].querySelector(textSelector));
              if (text) break;
              await new Promise(r => setTimeout(r, 200));
            }

            // Scrape using the same selectors as the extension
            const cues = [];
            if (panelType === 'modern') {
              for (const seg of segments) {
                const tsEl = seg.querySelector('.ytwTranscriptSegmentViewModelTimestamp');
                const timeText = getElementText(tsEl);
                const text = getModernSegmentText(seg);
                if (text) cues.push({ time: timeText, text: text.substring(0, 80) });
              }
            } else {
              for (const seg of segments) {
                const tsEl = seg.querySelector('.segment-timestamp, [class*="timestamp"]');
                const txtEl = seg.querySelector('.segment-text, [class*="text"], yt-formatted-string');
                const timeText = tsEl ? tsEl.innerText.trim() : '';
                const text = txtEl ? txtEl.innerText.trim() : '';
                if (text) cues.push({ time: timeText, text: text.substring(0, 80) });
              }
            }

            // Close the panel
            const closeBtn = panel.querySelector('#visibility-button button');
            if (closeBtn) closeBtn.click();

            resolve({ panelType, count: cues.length, first: cues[0] || null, last: cues[cues.length - 1] || null });
          } catch (e) {
            resolve({ error: e.message });
          }
        });
      `);

      assert.ok(!result.error, `Scraping failed: ${result.error}`);
      assert.strictEqual(
        result.panelType, "modern",
        `Expected modern transcript segments but got "${result.panelType}" — YouTube may have changed which UI this video uses`
      );
      assert.ok(result.count > 0, `Should have scraped cues, got ${result.count}`);
      assert.ok(result.first.time, `First cue should have a timestamp, got: "${result.first.time}"`);
      assert.ok(result.first.text.length > 0, "First cue should have non-empty text");
      assert.ok(
        /^\d+:\d+/.test(result.first.time),
        `Timestamp should match M:SS or H:MM:SS format, got: "${result.first.time}"`
      );
    } catch (e) {
      await saveDiagnostics(driver, "11-modern-transcript-scrape");
      throw e;
    }
  });
});
