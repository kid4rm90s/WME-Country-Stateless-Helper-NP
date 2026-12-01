// ==UserScript==
// @name         WME Country Stateless Helper NP
// @namespace    https://greasyfork.org/users/1087400
// @version      2.3.1
// @description  Detects when a Nepali city is assigned to a segment/venue and strips any auto-added state (e.g. Uttar Pradesh). Nepal has no states; this prevents cross-border state/country ID conflicts.
// @author       https://greasyfork.org/en/users/1087400-kid4rm90s
// @include      /^https:\/\/(www|beta)\.waze\.com\/(?!user\/)(.{2,6}\/)?editor\/?.*$/
// @exclude      https://www.waze.com/editor/sdk*
// @exclude      https://beta.waze.com/editor/sdk*
// @grant        GM_info
// @license      MIT
// @grant        unsafeWindow
// @grant        GM_xmlhttpRequest
// @connect      raw.githubusercontent.com
// @icon         https://www.google.com/s2/favicons?sz=64&domain=waze.com
// @require      https://greasyfork.org/scripts/560385/code/WazeToastr.js
// @downloadURL  https://raw.githubusercontent.com/kid4rm90s/WME-Country-Stateless-Helper-NP/main/WME-Country-Stateless-Helper-NP.user.js
// @updateURL    https://raw.githubusercontent.com/kid4rm90s/WME-Country-Stateless-Helper-NP/main/WME-Country-Stateless-Helper-NP.user.js
// ==/UserScript==

/* global WazeToastr */
(function () {
  'use strict';

  const updateMessage = `<strong>Version 2.3.1 - 2026-12-01:</strong><br>
    - Fixed undo loop where undoing a newly added/edited venue or segment re-triggered state stripping <br>
    - Auto-cascades undo past the script's synthetic state fix so a single <code>Ctrl+Z</code> removes mistakenly added venues/segments <br>
    - Fixed SDK <code>address.country?.id</code>, replaced deprecated <code>States.getAllWithoutDefault()</code>, and added SDK v2.366+ edit/permission guards <br>`;
  const scriptName = GM_info.script.name;
  const scriptVersion = GM_info.script.version;
  const downloadUrl =
    'https://raw.githubusercontent.com/kid4rm90s/WME-Country-Stateless-Helper-NP/main/WME-Country-Stateless-Helper-NP.user.js';
  const forumURL = 'https://github.com/kid4rm90s/WME-Country-Stateless-Helper-NP/issues';

  /**
   * Matches Nepal's 7 constitutional provinces for future-proofing `nepalHasOwnStates`
   * when WME enables states for Nepal (since current SDK `State` objects do not expose `countryId`,
   * and neighboring Indian state geometries overlap into Nepal).
   */
  const NEPAL_PROVINCE_PATTERN =
    /\b(koshi|madhesh|bagmati|gandaki|lumbini|karnali|sudurpashchim|sudurpaschim)\b/i;

  let wmeSDK;
  let nepalCountryId = null;
  /** Cached: true when Nepal defines its own states in WME (future-proofed) */
  let nepalHasOwnStates = false;
  /** State ID representing "no state" (default/empty state for countries without states) */
  let noStateId = null;
  /** Ensures DataModel tracking and event listeners are only registered once */
  let listenersRegistered = false;
  /** Cleanup callback for one-time Nepal country watcher when starting outside Nepal */
  let stopCountryWatch = null;
  /** Set of "dataModelName:objectId" keys currently being fixed — prevents re-entrant loops */
  const currentlyFixing = new Set();
  /** Pending debounced object checks ("dataModelName:objectId" -> { dataModelName, objectId, requireIsNew }) */
  const pendingObjectChecks = new Map();
  let queueFlushTimer = null;
  const OBJECT_CHECK_DEBOUNCE_MS = 50;
  /**
   * 1-based WME ActionManager stack depths pushed automatically by this script.
   * When the user presses Undo on one of these depths, we cascade `Editing.undo()`
   * so a single Ctrl+Z undoes the user's actual action (e.g. removing a wrong venue/segment).
   */
  const scriptAutoFixDepths = new Set();
  /** True while this script is executing its own `addCity`/`addStreet`/`updateAddress` mutations */
  let isApplyingAutoFix = false;
  /** True while `handleAfterUndo` is cascading `Editing.undo()` past synthetic script actions */
  let isCascadingUndo = false;
  /** Tracks redo stack size after undo so Redo (`Ctrl+Y`) can be distinguished from Undo (`Ctrl+Z`) */
  let lastKnownRedoCount = 0;
  /** When true, automatic pre-save fixing is suspended while the user is undoing */
  let suspendFixing = false;

  // ─── User Configuration ───────────────────────────────────────────────────

  const CONFIG = {
    // Set to true to enable debug console logging
    debug: false,
  };

  // ─── SDK Initialization ───────────────────────────────────────────────────

  /**
   * WME injects window.SDK_INITIALIZED (a Promise) on page load.
   * Guard its existence (e.g. auth redirects), wait for it, then call unsafeWindow.getWmeSdk() (synchronous).
   */
  if (!unsafeWindow.SDK_INITIALIZED) {
    console.warn(`${scriptName}: unsafeWindow.SDK_INITIALIZED is undefined — skipping initialization.`);
    return;
  }

  unsafeWindow.SDK_INITIALIZED
    .then(async () => {
      wmeSDK = unsafeWindow.getWmeSdk({
        scriptId: 'StatelessHelperNP',
        scriptName: 'WME Country Stateless Helper NP',
        mode: 'async', // Opts into Async mode — all SDK module methods (except Events/Errors) return Promises
      });

      // Wait for wme-ready (guarantees initialized + logged-in + initial map data & countries loaded)
      if (!(await wmeSDK.State.isReady())) {
        await wmeSDK.Events.once({ eventName: 'wme-ready' });
      }

      scriptupdatemonitor();
      await init();
    })
    .catch((err) => {
      console.error(`${scriptName}: SDK initialization failed:`, err);
    });

  // ─── Initialization & Country Context ─────────────────────────────────────

  async function init() {
    log('WME ready — checking country context');

    const activated = await tryActivateNepal(true);
    if (!activated) {
      // Editor may have opened WME on the Indian side of the border and pan into Nepal later
      stopCountryWatch = wmeSDK.Events.on({
        eventName: 'wme-map-data-loaded',
        eventHandler: async () => {
          try {
            if (await tryActivateNepal(false)) {
              stopCountryWatch?.();
              stopCountryWatch = null;
            }
          } catch (e) {
            console.error(`${scriptName}: map-data-loaded country check failed:`, e);
          }
        },
      });
    }
  }

  /**
   * Attempt to locate Nepal in `DataModel.Countries` and activate listeners.
   * @param {boolean} isInitialLoad
   * @returns {Promise<boolean>} true when Nepal is loaded and monitoring is active
   */
  async function tryActivateNepal(isInitialLoad) {
    const countries = await wmeSDK.DataModel.Countries.getAll();
    const nepal = countries.find((c) => c.abbr === 'NP' || c.name === 'Nepal');

    if (!nepal) {
      if (isInitialLoad) {
        log('Nepal not in initial viewport — watching wme-map-data-loaded for border pan.');
      }
      return false;
    }

    nepalCountryId = nepal.id;
    await resolveStateContext();
    registerEditorListeners();

    const modeMsg = nepalHasOwnStates
      ? 'States detected for Nepal — stateless stripping disabled.'
      : 'Stateless mode: stripping auto-added states.';
    console.info(`${scriptName}: Active — monitoring Nepal (ID ${nepalCountryId}). ${modeMsg}`);
    WazeToastr.Alerts.info(
      scriptName,
      `Active — monitoring Nepal (ID ${nepalCountryId}). ${modeMsg}`,
      false,
      false,
      3000
    );
    return true;
  }

  function registerEditorListeners() {
    if (listenersRegistered) return;
    listenersRegistered = true;

    // Enable tracking for relevant models
    wmeSDK.Events.trackDataModelEvents({ dataModelName: 'segments' });
    wmeSDK.Events.trackDataModelEvents({ dataModelName: 'venues' });

    // Register data model event listeners
    wmeSDK.Events.on({ eventName: 'wme-data-model-objects-added', eventHandler: handleObjectsAdded });
    wmeSDK.Events.on({ eventName: 'wme-data-model-objects-changed', eventHandler: handleObjectsChanged });
    wmeSDK.Events.on({ eventName: 'wme-data-model-objects-saved', eventHandler: handleObjectsSaved });

    // Undo/redo & edit lifecycle handling — prevent undo re-fix loops and cascade synthetic fixes
    wmeSDK.Events.on({ eventName: 'wme-after-edit', eventHandler: handleAfterEdit });
    wmeSDK.Events.on({ eventName: 'wme-after-undo', eventHandler: handleAfterUndo });
    wmeSDK.Events.on({ eventName: 'wme-after-redo-clear', eventHandler: handleAfterRedoClear });
    wmeSDK.Events.on({ eventName: 'wme-no-edits', eventHandler: handleNoEdits });
    wmeSDK.Events.on({
      eventName: 'wme-save-finished',
      eventHandler: ({ success }) => {
        if (success) resetUndoTracking();
      },
    });

    // Keep state context fresh on map data loads (e.g. if Nepal provinces are loaded on pan)
    wmeSDK.Events.on({
      eventName: 'wme-map-data-loaded',
      eventHandler: async () => {
        if (nepalHasOwnStates) return;
        try {
          const prevHasStates = nepalHasOwnStates;
          await resolveStateContext();
          if (!prevHasStates && nepalHasOwnStates) {
            console.info(`${scriptName}: Nepal states detected after map load — stateless stripping disabled.`);
            WazeToastr.Alerts.info(
              scriptName,
              'Nepal states detected — stateless stripping disabled.',
              false,
              false,
              4000
            );
          }
        } catch (e) {
          console.error(`${scriptName}: Failed to refresh state context:`, e);
        }
      },
    });
  }

  // ─── State Lookup ─────────────────────────────────────────────────────────

  /**
   * Resolve the numeric ID of the "no-state" default state and check whether
   * Nepal has its own states configured in WME yet, using only non-deprecated
   * `States.getAll()` and `States.hasNonDefaultStates()`.
   */
  async function resolveStateContext() {
    const [allStates, hasNonDefault] = await Promise.all([
      wmeSDK.DataModel.States.getAll(),
      wmeSDK.DataModel.States.hasNonDefaultStates(),
    ]);

    if (!hasNonDefault) {
      // No non-default states loaded — the only state in the model (if any) IS the default
      noStateId = allStates[0]?.id ?? 1;
      nepalHasOwnStates = false;
    } else {
      // Per WME SDK State docs: "The default empty state has null geometry."
      const def =
        allStates.find((s) => s.geometry === null && (!s.name || s.name === '')) ??
        allStates.find((s) => !s.name || s.name === '');
      noStateId = def?.id ?? 1;

      // Future-proof check for when WME adds Nepal's states:
      // 1. Supports s.countryId if exposed in a future WME SDK release
      // 2. Matches Nepal's 7 constitutional province names on current SDK State { id, name, geometry }
      //    without false positives from overlapping Indian state polygons (UP, Bihar, UK, WB, Sikkim)
      nepalHasOwnStates = allStates.some(
        (s) =>
          s.id !== noStateId &&
          Boolean(s.name) &&
          (s.countryId === nepalCountryId || NEPAL_PROVINCE_PATTERN.test(s.name))
      );
    }

    if (!noStateId) {
      console.warn(`${scriptName}: No-state ID resolved to ${noStateId} — Check if map data is fully loaded.`);
      WazeToastr.Alerts.warning(
        scriptName,
        `No-state ID resolved to ${noStateId} — Check if map data is fully loaded.`,
        false,
        false,
        5000
      );
    }
    log(`Resolved No-state ID: ${noStateId}, nepalHasOwnStates: ${nepalHasOwnStates}`);
  }

  // ─── Event Handlers & Debounced Queue ───────────────────────────────────

  function clearPendingObjectChecks() {
    if (queueFlushTimer !== null) {
      clearTimeout(queueFlushTimer);
      queueFlushTimer = null;
    }
    pendingObjectChecks.clear();
  }

  function resetUndoTracking() {
    clearPendingObjectChecks();
    scriptAutoFixDepths.clear();
    lastKnownRedoCount = 0;
    suspendFixing = false;
  }

  /**
   * Queue segment/venue checks over a short 50ms debounce window.
   * Crucially, inside WME's synchronous `ActionManager.undo()`, `wme-data-model-objects-changed`
   * fires BEFORE `wme-after-undo`. Deferring to a macrotask ensures `handleAfterUndo()` runs first,
   * sets `suspendFixing = true`, and cancels this queue before any undo revert can re-trigger a fix.
   */
  function enqueueObjectChecks(dataModelName, objectIds, requireIsNew) {
    if (dataModelName !== 'segments' && dataModelName !== 'venues') return;
    if (nepalHasOwnStates || isApplyingAutoFix || isCascadingUndo) return;

    for (const objectId of objectIds) {
      const key = `${dataModelName}:${objectId}`;
      if (currentlyFixing.has(key)) continue;

      const existing = pendingObjectChecks.get(key);
      if (existing) {
        // If objects-changed also fired for an added object, no longer require isNew check
        if (!requireIsNew) existing.requireIsNew = false;
      } else {
        pendingObjectChecks.set(key, { dataModelName, objectId, requireIsNew });
      }
    }

    if (pendingObjectChecks.size === 0 || queueFlushTimer !== null) return;

    queueFlushTimer = setTimeout(() => {
      queueFlushTimer = null;
      flushPendingObjectChecks();
    }, OBJECT_CHECK_DEBOUNCE_MS);
  }

  async function flushPendingObjectChecks() {
    if (nepalHasOwnStates || isCascadingUndo || pendingObjectChecks.size === 0) {
      pendingObjectChecks.clear();
      return;
    }

    try {
      // Distinguish Redo (Ctrl+Y, redoCount decreased) from active Undo (Ctrl+Z)
      if (suspendFixing) {
        const currentRedoCount = await wmeSDK.Editing.getRedoChangesCount();
        if (currentRedoCount < lastKnownRedoCount) {
          log(`Redo detected (redoCount ${lastKnownRedoCount} → ${currentRedoCount}) — resuming fixes`);
          suspendFixing = false;
          lastKnownRedoCount = currentRedoCount;
        } else {
          lastKnownRedoCount = currentRedoCount;
          pendingObjectChecks.clear();
          return;
        }
      }

      const batch = Array.from(pendingObjectChecks.values());
      pendingObjectChecks.clear();

      let fixCount = 0;

      for (const { dataModelName, objectId, requireIsNew } of batch) {
        if (suspendFixing || isCascadingUndo) break;

        if (requireIsNew) {
          const idValue = dataModelName === 'segments' ? Number(objectId) : String(objectId);
          let isNewObject = false;
          try {
            isNewObject = await wmeSDK.DataModel.isNew({ dataModelName, objectId: idValue });
          } catch {
            continue;
          }
          if (!isNewObject) continue;
        }

        if (await checkAndFixAddress(dataModelName, objectId)) {
          fixCount++;
        }
      }

      if (fixCount > 0) {
        console.info(`${scriptName}: Proactively intercepted ${fixCount} incorrect state(s).`);
      }
    } catch (e) {
      // Event handlers / async callbacks must never reject unhandled
      console.error(`${scriptName}: flushPendingObjectChecks failed:`, e);
    }
  }

  /**
   * Handle wme-data-model-objects-added — queues newly drawn segments/venues
   * (`DataModel.isNew === true`), ignoring pre-existing server objects loaded on pan.
   */
  function handleObjectsAdded(event) {
    enqueueObjectChecks(event.dataModelName, event.objectIds, true);
  }

  /**
   * Handle wme-data-model-objects-changed — queues modified segments/venues before save.
   */
  function handleObjectsChanged(event) {
    enqueueObjectChecks(event.dataModelName, event.objectIds, false);
  }

  /**
   * Handle wme-data-model-objects-saved — fires after objects are committed
   * to the server. If a saved segment/venue still has a Nepali city with a
   * non-default state, fix the address and trigger a guarded corrective save.
   */
  async function handleObjectsSaved(event) {
    const { dataModelName, objectIds } = event;

    if (dataModelName !== 'segments' && dataModelName !== 'venues') return;
    if (nepalHasOwnStates) return;

    // User explicitly saved — clear any prior undo suspension
    resetUndoTracking();

    let needsFix = false;

    try {
      for (const objectId of objectIds) {
        if (await checkAndFixAddress(dataModelName, objectId)) {
          needsFix = true;
        }
      }

      if (!needsFix) return;

      const [pendingCount, canEdit, saveMode] = await Promise.all([
        wmeSDK.Editing.getUnsavedChangesCount(),
        wmeSDK.Editing.isEditingAllowed(),
        wmeSDK.Editing.getCurrentSaveMode(),
      ]);

      // Editing.save() throws InvalidStateError if nothing pending, disabled, or in SUGGESTING mode
      if (pendingCount <= 0 || !canEdit || saveMode !== 'EDITING') {
        log(
          `Corrective auto-save skipped (pending=${pendingCount}, canEdit=${canEdit}, saveMode=${saveMode})`
        );
        return;
      }

      console.info(`${scriptName}: objects-saved cleanup — ${pendingCount} correction(s) pending. Saving...`);
      WazeToastr.Alerts.info(scriptName, `Corrections pending: ${pendingCount}. Saving...`, false, false, 3000);

      try {
        await wmeSDK.Editing.save();
        console.info(`${scriptName}: objects-saved cleanup — Corrective save successful.`);
        WazeToastr.Alerts.success(scriptName, 'Corrective save successful.', false, false, 3000);
      } catch (e) {
        if (e instanceof wmeSDK.Errors.InvalidStateError) {
          console.warn(`${scriptName}: Corrective save skipped (${e.message})`);
        } else {
          console.error(`${scriptName}: objects-saved cleanup — Corrective save failed:`, e);
          WazeToastr.Alerts.error(scriptName, `Corrective save failed: ${e.message}`);
        }
      }
    } catch (e) {
      console.error(`${scriptName}: objects-saved handler failed:`, e);
    }
  }

  // ─── Core Logic ──────────────────────────────────────────────────────────

  function getAddressCountryId(addr) {
    return addr?.country?.id ?? addr?.city?.countryId ?? null;
  }

  function hasInvalidNepalState(addr) {
    if (!addr || addr.isEmpty) return false;
    if (getAddressCountryId(addr) !== nepalCountryId) return false;
    return Boolean(addr.state && addr.state.id !== noStateId);
  }

  /**
   * Inspect a segment's alternate street IDs and rebind any alternate street
   * whose Nepali city was assigned a non-default (overlapping Indian) state
   * to the clean stateless Nepali city/street.
   *
   * @param {number[]} alternateStreetIds
   * @returns {Promise<{ streetIds: number[], changed: boolean, strippedNames: string[] }>}
   */
  async function resolveCleanAlternateStreetIds(alternateStreetIds) {
    if (!alternateStreetIds?.length) {
      return { streetIds: [], changed: false, strippedNames: [] };
    }

    const cleanedIds = [];
    const seenIds = new Set();
    let changed = false;
    const strippedNames = [];

    for (const streetId of alternateStreetIds) {
      let targetStreetId = streetId;

      try {
        const street = await wmeSDK.DataModel.Streets.getById({ streetId });
        if (street && street.cityId != null) {
          const city = await wmeSDK.DataModel.Cities.getById({ cityId: street.cityId });
          if (city && city.countryId === nepalCountryId && city.stateId && city.stateId !== noStateId) {
            const pollutedState = await wmeSDK.DataModel.States.getById({ stateId: city.stateId });
            const cityName = city.isEmpty ? '' : (city.name ?? '');
            const streetName = street.isEmpty ? '' : (street.name ?? '');

            let cleanCity =
              cityName === ''
                ? (await wmeSDK.DataModel.Cities.getAll()).find(
                    (c) =>
                      c.isEmpty &&
                      c.countryId === nepalCountryId &&
                      (!c.stateId || c.stateId === noStateId)
                  )
                : await wmeSDK.DataModel.Cities.getCity({
                    cityName,
                    countryId: nepalCountryId,
                    stateId: noStateId,
                  });

            if (!cleanCity) {
              cleanCity = await wmeSDK.DataModel.Cities.addCity({
                cityName,
                countryId: nepalCountryId,
                stateId: noStateId,
              });
            }

            let cleanStreet = await wmeSDK.DataModel.Streets.getStreet({
              cityId: cleanCity.id,
              streetName,
            });
            if (!cleanStreet) {
              cleanStreet = await wmeSDK.DataModel.Streets.addStreet({
                cityId: cleanCity.id,
                streetName,
              });
            }

            if (cleanStreet && cleanStreet.id !== streetId) {
              targetStreetId = cleanStreet.id;
              changed = true;
              strippedNames.push(pollutedState?.name || `ID ${city.stateId}`);
            }
          }
        }
      } catch (e) {
        log(`Alternate street ${streetId} state cleanup skipped (${e.message})`);
      }

      if (!seenIds.has(targetStreetId)) {
        seenIds.add(targetStreetId);
        cleanedIds.push(targetStreetId);
      } else {
        changed = true; // Deduplicated after rebinding to an already-attached clean alt street
      }
    }

    return { streetIds: cleanedIds, changed, strippedNames };
  }

  /**
   * Execute an automatic SDK mutation while suppressing self-triggered edit/change listeners
   * and recording the exact WME ActionManager undo stack depth(s) pushed by this script.
   *
   * @template T
   * @param {() => Promise<T>} mutationFn
   * @returns {Promise<T>}
   */
  async function runTrackedAutoFixMutation(mutationFn) {
    isApplyingAutoFix = true;
    try {
      const beforeCount = await wmeSDK.Editing.getUnsavedChangesCount();
      const result = await mutationFn();
      const afterCount = await wmeSDK.Editing.getUnsavedChangesCount();
      for (let depth = beforeCount + 1; depth <= afterCount; depth++) {
        scriptAutoFixDepths.add(depth);
      }
      return result;
    } finally {
      isApplyingAutoFix = false;
    }
  }

  /**
   * For a given segment or venue, read its current address (and alternate streets for segments).
   * If Nepal has no states configured in WME yet, strip any non-default state
   * by setting `stateId` to the "no-state" default.
   *
   * @param {'segments' | 'venues'} dataModelName
   * @param {string|number} objectId
   * @returns {Promise<boolean>} true if a fix was applied
   */
  async function checkAndFixAddress(dataModelName, objectId) {
    if (!nepalCountryId || !noStateId || nepalHasOwnStates) return false;
    if (suspendFixing || isCascadingUndo) return false;

    const fixKey = `${dataModelName}:${objectId}`;

    // Recursion guard: skip if we're already fixing this object
    if (currentlyFixing.has(fixKey)) return false;

    currentlyFixing.add(fixKey);

    try {
      const idValue = dataModelName === 'segments' ? Number(objectId) : String(objectId);

      // SDK v2.366+ enforces edit auth guards on updateAddress / addStreet
      if (!(await wmeSDK.Editing.isEditingAllowed())) {
        log(`Skip ${dataModelName} ${objectId}: editing not allowed`);
        return false;
      }

      // Skip deleted or already-removed objects cleanly
      try {
        if (await wmeSDK.DataModel.isDeleted({ dataModelName, objectId: idValue })) {
          log(`Skip ${dataModelName} ${objectId}: object is marked deleted`);
          return false;
        }
      } catch (e) {
        log(`Skip ${dataModelName} ${objectId}: not available in DataModel (${e.message})`);
        return false;
      }

      let address;
      try {
        address =
          dataModelName === 'segments'
            ? await wmeSDK.DataModel.Segments.getAddress({ segmentId: idValue })
            : await wmeSDK.DataModel.Venues.getAddress({ venueId: idValue });
      } catch (e) {
        log(`Skip ${dataModelName} ${objectId}: getAddress failed (${e.message})`);
        return false;
      }

      const primaryNeedsFix = hasInvalidNepalState(address);
      const altNeedsFix =
        dataModelName === 'segments' &&
        Array.isArray(address?.altStreets) &&
        address.altStreets.some(hasInvalidNepalState);

      if (!primaryNeedsFix && !altNeedsFix) {
        log(`Skip ${dataModelName} ${objectId}: no Nepal state fix needed`);
        return false;
      }

      // ── Object-level permission & editability checks (only paid when a fix is needed) ──
      if (dataModelName === 'segments') {
        const seg = await wmeSDK.DataModel.Segments.getById({ segmentId: idValue });
        if (!seg) return false;

        if (!(await wmeSDK.DataModel.Segments.hasPermissions({ segmentId: idValue }))) {
          log(`Skip segment ${objectId}: insufficient segment permissions`);
          return false;
        }

        // Re-check undo state right before mutating in case Undo occurred during async reads
        if (suspendFixing || isCascadingUndo) return false;

        return await runTrackedAutoFixMutation(async () => {
          const altResult = altNeedsFix
            ? await resolveCleanAlternateStreetIds(seg.alternateStreetIds)
            : { streetIds: seg.alternateStreetIds ?? [], changed: false, strippedNames: [] };

          if (!primaryNeedsFix && !altResult.changed) {
            return false;
          }

          const detectedStates = [
            ...(primaryNeedsFix ? [`"${address.state.name}" (ID ${address.state.id})`] : []),
            ...altResult.strippedNames.map((n) => `alt "${n}"`),
          ].join(', ');

          console.info(
            `${scriptName}: *** FIX TRIGGERED for segment ${objectId} — state ${detectedStates}` +
              ` set in stateless country, overriding with no-state (ID ${noStateId})`
          );
          WazeToastr.Alerts.info(
            scriptName,
            `Fix triggered for segment: state ${detectedStates} → no-state.`,
            false,
            false,
            4000
          );

          let addressData;
          if (primaryNeedsFix) {
            // Form B (SegmentAddressData raw components — no houseNumber property on segments)
            addressData = {
              countryId: nepalCountryId,
              stateId: noStateId,
              cityName: address.city?.name ?? '',
              streetName: address.street?.name ?? '',
            };
            if (altResult.streetIds.length) {
              addressData.alternateStreetIds = altResult.streetIds;
            }
          } else {
            // Only alternate street(s) had an invalid state — preserve primaryStreetId via Form A
            addressData = {
              primaryStreetId: seg.primaryStreetId,
              alternateStreetIds: altResult.streetIds,
            };
          }

          await wmeSDK.DataModel.Segments.updateAddress({ segmentId: idValue, addressData });
          return true;
        });
      } else {
        const venue = await wmeSDK.DataModel.Venues.getById({ venueId: idValue });
        // Unapproved PUR venues and ad-locked venues cannot be edited (Venue JSDoc)
        if (!venue || !venue.approved || venue.isAdLocked) {
          log(`Skip venue ${objectId}: unapproved PUR or ad-locked`);
          return false;
        }

        if (
          !(await wmeSDK.DataModel.Venues.hasPermissions({
            venueId: idValue,
            permission: 'EDIT_PROPERTIES',
          }))
        ) {
          log(`Skip venue ${objectId}: insufficient EDIT_PROPERTIES permission`);
          return false;
        }

        // Re-check undo state right before mutating in case Undo occurred during async reads
        if (suspendFixing || isCascadingUndo) return false;

        return await runTrackedAutoFixMutation(async () => {
          console.info(
            `${scriptName}: *** FIX TRIGGERED for venue ${objectId}` +
              ` — state "${address.state.name}" (ID ${address.state.id})` +
              ` set in stateless country, overriding with no-state (ID ${noStateId})`
          );
          WazeToastr.Alerts.info(
            scriptName,
            `Fix triggered for venue: state "${address.state.name}" → no-state.`,
            false,
            false,
            4000
          );

          // Form B (VenueAddressData raw components)
          const addressData = {
            countryId: nepalCountryId,
            stateId: noStateId,
            cityName: address.city?.name ?? '',
            streetName: address.street?.name ?? '',
          };
          if (address.houseNumber != null) {
            addressData.houseNumber = address.houseNumber;
          }

          await wmeSDK.DataModel.Venues.updateAddress({ venueId: idValue, addressData });
          return true;
        });
      }
    } catch (e) {
      if (
        e instanceof wmeSDK.Errors.DataModelNotFoundError ||
        e instanceof wmeSDK.Errors.InvalidStateError
      ) {
        log(`Skipped ${dataModelName} ${objectId} during updateAddress (${e.name}: ${e.message})`);
        return false;
      }
      console.error(`${scriptName}: Failed to fix address for ${dataModelName} ${objectId}`, e);
      WazeToastr.Alerts.error(
        scriptName,
        `Failed to fix address for ${dataModelName} ${objectId}: ${e.message}`
      );
      return false;
    } finally {
      currentlyFixing.delete(fixKey);
    }
  }

  // ─── Undo / Redo & Edit Lifecycle Handlers ──────────────────────────────

  /**
   * Fires after any genuine user create/edit/delete action (`wme-after-edit`).
   * Resumes automatic state stripping after an earlier undo session.
   */
  function handleAfterEdit() {
    if (isApplyingAutoFix || isCascadingUndo) return;
    suspendFixing = false;
  }

  /**
   * Fires after WME performs an undo (`wme-after-undo`).
   * 1. Synchronously suspends fixing and cancels any queued `objects-changed` checks
   *    (which WME dispatches *before* `wme-after-undo` inside `ActionManager.undo()`).
   * 2. If the action just undone was pushed automatically by this script (tracked in
   *    `scriptAutoFixDepths`), cascades `wmeSDK.Editing.undo()` so a single `Ctrl+Z`
   *    also undoes the user's underlying action (e.g. removing a mistakenly added venue/segment).
   */
  async function handleAfterUndo() {
    // Must be synchronous BEFORE any await so queued handlers see it immediately
    suspendFixing = true;
    clearPendingObjectChecks();

    // Prevent re-entrant loop when our own cascaded `Editing.undo()` fires `wme-after-undo`
    if (isCascadingUndo) return;

    isCascadingUndo = true;
    try {
      let currentCount = await wmeSDK.Editing.getUnsavedChangesCount();
      let justUndoneDepth = currentCount + 1;

      while (scriptAutoFixDepths.has(justUndoneDepth) && currentCount > 0) {
        scriptAutoFixDepths.delete(justUndoneDepth);
        log(`Cascading undo past synthetic state-fix at stack depth ${justUndoneDepth}`);
        await wmeSDK.Editing.undo();
        currentCount = await wmeSDK.Editing.getUnsavedChangesCount();
        justUndoneDepth = currentCount + 1;
      }

      // Prune any stale depths above currentCount
      for (const depth of scriptAutoFixDepths) {
        if (depth > currentCount) {
          scriptAutoFixDepths.delete(depth);
        }
      }

      lastKnownRedoCount = await wmeSDK.Editing.getRedoChangesCount();

      // If all edits have been undone, immediately re-arm for the next fresh edit
      if (currentCount === 0) {
        suspendFixing = false;
      }
    } catch (e) {
      if (!(e instanceof wmeSDK.Errors.InvalidStateError)) {
        console.error(`${scriptName}: after-undo handler failed:`, e);
      }
    } finally {
      clearPendingObjectChecks();
      isCascadingUndo = false;
    }
  }

  /**
   * Fires when the user performs a new edit while redo history existed (`wme-after-redo-clear`).
   * Ignores redo-clears caused by our own auto-fix; otherwise resumes normal fixing.
   */
  async function handleAfterRedoClear() {
    if (isApplyingAutoFix || isCascadingUndo) return;

    suspendFixing = false;
    lastKnownRedoCount = 0;

    try {
      const currentCount = await wmeSDK.Editing.getUnsavedChangesCount();
      for (const depth of scriptAutoFixDepths) {
        if (depth > currentCount) {
          scriptAutoFixDepths.delete(depth);
        }
      }
    } catch (e) {
      console.error(`${scriptName}: after-redo-clear handler failed:`, e);
    }
  }

  /**
   * Fires when the last edit is undone or saved (`wme-no-edits`).
   */
  function handleNoEdits() {
    if (isCascadingUndo) return;
    resetUndoTracking();
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────

  function log(...args) {
    if (CONFIG.debug) {
      console.log(`${scriptName}:`, ...args);
    }
  }

  function scriptupdatemonitor() {
    if (WazeToastr?.Ready) {
      // Create and start the ScriptUpdateMonitor
      // For GitHub raw URLs, we need to specify metaUrl explicitly (same as downloadUrl for GitHub)
      const updateMonitor = new WazeToastr.Alerts.ScriptUpdateMonitor(
        scriptName,
        scriptVersion,
        downloadUrl,
        GM_xmlhttpRequest,
        downloadUrl, // metaUrl - for GitHub, use the same URL as it contains the @version tag
        /@version\s+(.+)/i // metaRegExp - extracts version from @version tag
      );
      updateMonitor.start(2, true); // Check every 2 hours, check immediately

      // Show the update dialog for the current version
      WazeToastr.Interface.ShowScriptUpdate(scriptName, scriptVersion, updateMessage, downloadUrl, forumURL);
    } else {
      setTimeout(scriptupdatemonitor, 250);
    }
  }
})();

/* Changelog
<strong>Version 2.3.1 - 2026-12-01:</strong><br>
    - Fixed undo re-trigger loop (objects-changed firing before wme-after-undo) <br>
    - Added ActionManager depth tracking + Editing.undo() cascade so a single Ctrl+Z removes mistakenly added venues/segments <br>
<strong>Version 2.3.0 - 2026-12-01:</strong><br>
    - Fixed BaseAddress country detection (address.country?.id) <br>
    - Replaced deprecated States.getAllWithoutDefault() and future-proofed nepalHasOwnStates against overlapping Indian state polygons <br>
    - Added alternate street state cleanup, new-object interception, lazy border-pan activation, SDK v2.366+ edit/permission guards, and targeted undo/redo tracking <br>
<strong>Version 2.2.0 - 2026-11-01:</strong><br>
    - Migrated to WME SDK Async mode (mode: 'async') <br>
    - DataModel / Editing / State calls are now awaited <br>
<strong>Version 2.0.8 - 2026-07-21:</strong><br>
    - Fixed issue with no-state ID resolution <br>
*/
