/* ═══════════════════════════════════════════════════════════
   APP.JS — Main controller, socket wiring, state management
   ═══════════════════════════════════════════════════════════ */

(() => {
  const SEAT_KEY = 'drawmafia_seat';
  const NAME_KEY = 'drawmafia_name';
  const MUTED_KEY = 'drawmafia_muted';
  const WAKE_NOTE_DELAY = 1500;
  const CHAT_IDS = ['chat-lobby', 'chat-game', 'chat-game-mobile'];
  const PHASE_LABELS = {
    drawing: 'Drawing',
    discussion: 'Discussion',
    voting: 'Voting',
    'word-guess': 'Word Guess',
  };

  const state = {
    socket: null,
    myId: null,
    myName: '',
    roomCode: null,
    isHost: false,
    currentScreen: 'home',
    roomState: 'lobby',
    settings: {},
    players: [],
    myRole: null,
    myWord: null,
    myWordLength: 0,
    category: null,
    isOut: false, // voted out: watching, not playing
    currentPhase: null,
    currentTurnId: null,
    votes: {},
    selectedVote: null,
    uiTimerHandle: null,
    snipeTimerHandle: null,
    timerStart: 0,
    timerDuration: 0,
    codeRevealed: false,
    reconnectToken: null,
    lastGameOutcome: null,
    announceTimer: null,
  };

  const $ = (s) => document.querySelector(s);

  // ── Storage ───────────────────────────────────────────────
  // A browser can block storage, and then even touching it throws. The game works
  // without it.
  function openStore(name) {
    const attempt = (action) => {
      try { return action(window[name]); } catch { return null; }
    };
    return {
      get: (key) => attempt((s) => s.getItem(key)),
      set: (key, value) => attempt((s) => s.setItem(key, value)),
      remove: (key) => attempt((s) => s.removeItem(key)),
    };
  }

  const tabStore = openStore('sessionStorage'); // survives a refresh of this tab
  const browserStore = openStore('localStorage'); // shared by all tabs

  // ── Seat ──────────────────────────────────────────────────
  // The server gives us a token for our seat in a room, and with it this tab gets
  // the seat back after a refresh. The browser store has it too, in case the tab
  // was closed. By then another tab may be using the seat, so for that copy we
  // only ask for the seat if it is free.
  function readSeat(store) {
    try { return JSON.parse(store.get(SEAT_KEY)); } catch { return null; }
  }

  function saveSeat({ reconnectToken: token, roomCode }) {
    const seat = JSON.stringify({ token, roomCode });
    tabStore.set(SEAT_KEY, seat);
    browserStore.set(SEAT_KEY, seat);
  }

  function forgetSeat(token) {
    [tabStore, browserStore].forEach((store) => {
      const seat = readSeat(store);
      if (seat && seat.token === token) store.remove(SEAT_KEY);
    });
  }

  // The seat this tab is in, or was in before a refresh.
  function ownSeat() {
    if (state.roomCode) return { token: state.reconnectToken, roomCode: state.roomCode };
    return readSeat(tabStore);
  }

  function seatAuth() {
    const own = ownSeat();
    if (own) return { token: own.token };
    const last = readSeat(browserStore);
    return last ? { token: last.token, onlyIfFree: true } : {};
  }

  // ── Connection ────────────────────────────────────────────
  let wakeNoteTimer = null;

  // Free hosting puts the server to sleep when nobody is playing, and waking it
  // takes a while. Say so, or the page looks broken.
  function setOnline(isOnline) {
    const note = $('#wake-note');
    const banner = $('#offline-banner');
    const wasShown = note.textContent || banner.textContent;
    clearTimeout(wakeNoteTimer);
    note.textContent = '';
    banner.textContent = '';

    if (isOnline) {
      if (wasShown) UI.toast('Connected', 'success');
    } else if (state.roomCode) {
      banner.textContent = 'Connection lost. Reconnecting…';
    } else {
      wakeNoteTimer = setTimeout(() => {
        note.textContent = 'Waking up the server. This can take up to a minute.';
      }, WAKE_NOTE_DELAY);
    }
  }

  function connectSocket() {
    setOnline(false);
    state.socket = io({
      transports: ['websocket', 'polling'],
      tryAllTransports: true,
      auth: (send) => send(seatAuth()),
    });

    state.socket.on('connect', () => {
      setOnline(true);
      state.socket.emit('sync'); // if we have a seat, the server answers with 'reconnected'
    });

    state.socket.on('disconnect', () => setOnline(false));

    state.socket.on('reconnected', (data) => {
      enterRoom(data);
      // During a game, the messages for the current phase come right after this.
      if (!data.inGame) showScreen('lobby');
    });

    // The server restarted, or we were away for too long.
    state.socket.on('seat-lost', (data) => {
      const own = ownSeat();
      forgetSeat(data.token);
      if (!own) return; // left over from an earlier visit
      resetState();
      showScreen('home');
      $('#input-code').value = own.roomCode;
      UI.toast('You lost your seat in the room. Try joining again.', 'error');
    });

    state.socket.on('seat-moved', () => {
      tabStore.remove(SEAT_KEY);
      state.reconnectToken = null; // the other tab needs it, so don't forget it
      resetState();
      showScreen('home');
      UI.toast('You are playing in another tab now', 'info');
    });

    state.socket.on('error', (data) => {
      UI.toast(data.message || 'Error', 'error');
      resetHomeButtons();
      updateStartButton();
    });

    // ── Room events ──
    state.socket.on('room-created', (data) => {
      enterRoom(data);
      showScreen('lobby');
    });

    state.socket.on('room-joined', (data) => {
      enterRoom(data);
      showScreen('lobby');
    });

    state.socket.on('player-joined', (data) => {
      if (data.room) applyRoomState(data.room);
      AudioEngine.playDing();
    });

    // The three below are each followed by 'room-updated'.
    state.socket.on('player-left', (data) => {
      if (state.roomState === 'playing') UI.toast(nameOf(data.playerId) + ' left the game', 'info');
      if (data.newHost === state.myId) UI.toast('You are now the host', 'info');
    });

    state.socket.on('player-disconnected', (data) => {
      UI.toast(nameOf(data.playerId) + ' lost the connection', 'info');
    });

    state.socket.on('player-reconnected', (data) => {
      UI.toast(nameOf(data.playerId) + ' is back', 'info');
    });

    state.socket.on('player-kicked', () => {
      UI.toast('You were kicked by the host', 'error');
      resetState();
      showScreen('home');
    });

    state.socket.on('room-updated', (data) => {
      if (data.room) {
        applyRoomState(data.room);
        if (state.roomState === 'playing') {
          updateGamePlayerList();
        }
      }
    });

    state.socket.on('settings-updated', (data) => {
      state.settings = data.settings;
      renderLobbySettings();
    });

    // ── Game events ──
    state.socket.on('game-started', () => { state.roomState = 'playing'; });

    // Any of the messages from here on can be the first one we get, after a refresh.
    state.socket.on('role-assigned', (data) => {
      state.myRole = data.role;
      state.myWord = data.word;
      state.myWordLength = data.wordLength || 0;
      state.category = data.category;
      state.isOut = false;
    });

    state.socket.on('round-started', (data) => {
      state.currentPhase = 'role-reveal';
      showRoleReveal(data);
    });

    state.socket.on('phase-changed', (data) => {
      state.currentPhase = data.phase;
      removeSnipeOverlay();
      openGameScreen(data);
      switch (data.phase) {
        case 'drawing':
          if (!data.persistDrawings) DrawCanvas.clearCanvas();
          DrawCanvas.setLiveStreaming(data.drawingVisibility === 'live');
          break;
        case 'discussion':
          $('#disc-tools').style.display = '';
          $('#disc-overlay').style.display = '';
          startTimer('g', data.duration, data.timeLeft);
          break;
        case 'voting':
          if (!state.isOut) $('#vote-tools').style.display = '';
          showInlineVoting(data);
          startTimer('g', data.duration, data.timeLeft);
          break;
        case 'word-guess':
          showWordGuess(data);
          startTimer('g', data.duration, data.timeLeft);
          break;
      }
    });

    state.socket.on('turn-started', (data) => {
      state.currentTurnId = data.playerId;
      updateGameTurn(data);
      startTimer('g', data.drawTime, data.timeLeft);
    });

    state.socket.on('turn-ended', (data) => {
      state.currentTurnId = null;
      const banner = $('#turn-banner');
      if (banner) banner.style.display = 'none';
      DrawCanvas.disableDrawing();
      DrawCanvas.handleDrawEnd({});
      const drawTools = $('#draw-tools');
      if (drawTools) drawTools.style.display = 'none';
    });

    state.socket.on('turn-strokes', (data) => DrawCanvas.revealTurnStrokes(data));

    state.socket.on('draw-start', (data) => DrawCanvas.handleDrawStart(data));
    state.socket.on('draw-points', (data) => DrawCanvas.handleDrawPoints(data));
    state.socket.on('draw-end', (data) => DrawCanvas.handleDrawEnd(data));
    state.socket.on('stroke-undone', (data) => DrawCanvas.handleStrokeUndone(data));

    state.socket.on('canvas-strokes', (strokes) => DrawCanvas.setStrokes(strokes));

    state.socket.on('chat-message', (data) => {
      AudioEngine.playMessage();
      addChat(data);
    });

    state.socket.on('vote-cast', (data) => {
      state.votes[data.playerId] = true;
      updateInlineVoteCount();
    });

    state.socket.on('vote-results', (data) => {
      state.votes = data.votes || {};
      updateInlineVoteCount();
    });

    state.socket.on('ejected', (data) => {
      const msg = $('#ejected-msg');
      if (msg) msg.textContent = data.reason || 'You were voted out.';
      state.isOut = true;
      showEjectedOverlay(true);
      DrawCanvas.disableDrawing();
      hideAllBottomBars();
    });

    state.socket.on('round-results', (data) => showResults(data));

    state.socket.on('snipe-result', (data) => {
      const snipeBtn = $('#btn-snipe');
      if (snipeBtn) snipeBtn.style.display = 'none';
      if (data.correct) {
        UI.toast('The imposter sniped the word!', 'success');
        AudioEngine.playWinFanfare();
      } else {
        UI.toast('The imposter missed the snipe!', 'error');
        AudioEngine.playLoseBuzzer();
      }
    });

    state.socket.on('game-over', (data) => showAnnounce(data));

    state.socket.on('returned-to-lobby', (data) => {
      state.roomState = 'lobby';
      state.myRole = null;
      state.myWord = null;
      state.currentPhase = null;
      state.currentTurnId = null;
      state.votes = {};
      state.selectedVote = null;
      state.isOut = false;
      showEjectedOverlay(false);
      if (playAgainTimerInterval) { clearInterval(playAgainTimerInterval); playAgainTimerInterval = null; }
      if (state.announceTimer) { clearTimeout(state.announceTimer); state.announceTimer = null; }
      DrawCanvas.clearCanvas();
      clearUITimer();
      if (data && data.room) applyRoomState(data.room);
      showScreen('lobby');
      updateLobbyPlayers();
      renderLobbySettings();
      updateStartButton();
    });

    state.socket.on('removed-from-room', (data) => {
      if (playAgainTimerInterval) { clearInterval(playAgainTimerInterval); playAgainTimerInterval = null; }
      UI.toast(data.reason || 'You were removed from the room', 'error');
      resetState();
      showScreen('home');
    });

    state.socket.on('play-again-updated', (data) => {
      // A duration, not a clock time: the server's clock may not match ours.
      const deadline = data.timeLeftMs != null ? Date.now() + data.timeLeftMs : null;
      updatePlayAgainStatus(data.playAgainPlayers || [], deadline);
      startPlayAgainTimer(data.playAgainPlayers || [], deadline);
      if (data.playAgainPlayers.includes(state.myId)) showWaitingForOthers();
    });
  }

  // ── Room state ────────────────────────────────────────────
  function enterRoom(data) {
    state.myId = data.playerId;
    state.roomCode = data.roomCode;
    state.reconnectToken = data.reconnectToken;
    saveSeat(data);
    resetHomeButtons();
    applyRoomState(data.room);
    updateLobbyCodeDisplay();
    CHAT_IDS.forEach((id) => { document.getElementById(id).innerHTML = ''; });
    (data.chat || []).forEach(addChat);
  }

  function nameOf(playerId) {
    const player = state.players.find((p) => p.id === playerId);
    return player ? player.name : 'A player';
  }

  function addChat(message) {
    CHAT_IDS.forEach((id) => {
      const el = document.getElementById(id);
      UI.renderChat(el, message);
      while (el.children.length > 200) el.removeChild(el.firstChild);
    });
  }

  function applyRoomState(room) {
    state.roomState = room.state;
    state.players = room.players || [];
    state.settings = room.settings || {};
    state.isHost = room.host === state.myId;
    updateLobbyPlayers();
    renderLobbySettings();
    updateStartButton();
    const readyBtn = $('#btn-ready');
    if (readyBtn) {
      if (state.isHost) {
        readyBtn.style.display = 'none';
      } else {
        readyBtn.style.display = '';
        const me = state.players.find((p) => p.id === state.myId);
        readyBtn.textContent = me && me.ready ? '✓ Ready' : 'Ready';
        readyBtn.className = 'btn ' + (me && me.ready ? 'btn-primary' : 'btn-secondary');
      }
    }
  }

  function updateLobbyCodeDisplay() {
    const codeEl = $('#lobby-code');
    if (!codeEl) return;
    if (state.codeRevealed) {
      codeEl.textContent = state.roomCode || '------';
      codeEl.classList.remove('hidden-code');
      $('#eye-open').style.display = '';
      $('#eye-closed').style.display = 'none';
    } else {
      codeEl.textContent = state.roomCode ? '•'.repeat(state.roomCode.length) : '••••••';
      codeEl.classList.add('hidden-code');
      $('#eye-open').style.display = 'none';
      $('#eye-closed').style.display = '';
    }
  }

  function updateLobbyPlayers() {
    const container = document.getElementById('lobby-players');
    if (!container) return;
    UI.renderPlayerList(container, state.players, {
      myId: state.myId,
      isHost: state.isHost,
      onKick: (targetId) => state.socket.emit('kick-player', { targetId }),
    });
    updateStartButton();
  }

  function updateStartButton() {
    const btn = $('#btn-start');
    if (!btn) return;
    const imposterCount = (state.settings && state.settings.imposterCount) || 1;
    const minPlayers = imposterCount > 1 ? 6 : 3;
    const nonHostPlayers = state.players.filter((p) => !p.isHost && p.isConnected !== false);
    const readyCount = nonHostPlayers.filter((p) => p.ready).length;
    const allReady = nonHostPlayers.length > 0 && readyCount === nonHostPlayers.length;

    const canStart = state.isHost && state.players.length >= minPlayers;
    const away = state.players.find((p) => !p.isConnected);
    btn.disabled = !canStart || !!away || (nonHostPlayers.length > 0 && !allReady);
    if (canStart && away) {
      btn.textContent = 'Waiting for ' + away.name + ' to reconnect...';
    } else if (canStart && nonHostPlayers.length > 0) {
      btn.textContent = 'Start Game (' + readyCount + '/' + nonHostPlayers.length + ' ready)';
    } else if (canStart) {
      btn.textContent = 'Start Game';
    } else if (state.isHost) {
      btn.textContent = 'Start Game (' + state.players.length + '/' + minPlayers + ' min)';
    } else {
      btn.textContent = 'Waiting for host...';
    }
  }

  function renderLobbySettings() {
    const section = $('#settings-section');
    const container = $('#settings-controls');
    if (!section || !container) return;
    section.style.display = state.isHost ? '' : 'none';
    UI.renderSettings(container, state.settings, state.isHost, (changes) => {
      state.socket.emit('update-settings', { settings: changes });
    });
  }

  // ── Screens ───────────────────────────────────────────────
  function showScreen(name) {
    document.querySelectorAll('.screen').forEach((s) => s.classList.remove('active'));
    const screen = document.getElementById('screen-' + name);
    if (screen) {
      screen.classList.add('active');
      state.currentScreen = name;
      // A hidden chat can't scroll along with new messages.
      screen.querySelectorAll('.chat-messages').forEach((el) => { el.scrollTop = el.scrollHeight; });
    }
  }

  // ── Role Reveal ───────────────────────────────────────────
  function showRoleReveal(data) {
    const icon = $('#reveal-role-icon');
    const title = $('#reveal-title');
    const word = $('#reveal-word');

    if (state.isOut) {
      icon.textContent = '👀';
      title.textContent = 'You are watching';
      title.className = 'reveal-title';
      word.textContent = 'You were voted out, but you can see how it ends.';
    } else if (state.myRole === 'imposter') {
      icon.textContent = '🎭';
      title.textContent = 'You are the Imposter!';
      title.className = 'reveal-title imposter';
      word.innerHTML = 'Observe and blend in. <em>You don\'t know the word.</em>';
    } else {
      icon.textContent = '🎨';
      title.textContent = 'You are an Artist!';
      title.className = 'reveal-title artist';
      word.innerHTML = 'The word is: <strong>' + UI.escapeHtml(state.myWord || '???') + '</strong>';
    }

    const catEl = $('#reveal-category');
    if (catEl && state.category && state.category !== 'all') {
      catEl.textContent = 'Category: ' + state.category;
      catEl.style.display = '';
    } else if (catEl) {
      catEl.style.display = 'none';
    }

    $('#reveal-round').textContent = data.round;
    $('#reveal-total').textContent = data.totalRounds;
    showScreen('role-reveal');
    AudioEngine.playReveal();
  }

  // ── Game Screen ───────────────────────────────────────────
  function openGameScreen(data) {
    showScreen('game');
    DrawCanvas.disableDrawing();
    DrawCanvas.resize();
    state.currentTurnId = null;
    setupGameScreen();
    hideAllBottomBars();
    showEjectedOverlay(state.isOut);
    $('#turn-banner').style.display = 'none';
    $('#disc-overlay').style.display = 'none';
    $('#g-round').textContent = 'Round ' + data.round + '/' + data.totalRounds;
    $('#g-phase').textContent = PHASE_LABELS[data.phase];
    if (state.settings.mode === 'blind' && data.phase !== 'drawing') {
      $('#g-word-bar').style.display = 'none';
    }
  }

  function setupGameScreen() {
    updateGamePlayerList();
    const wordBar = $('#g-word-bar');
    if (wordBar) wordBar.style.display = '';
    if (state.myRole === 'imposter' && state.settings.mode === 'classic') {
      const len = state.myWordLength || 0;
      const underscores = Array(len).fill('_').join(' ');
      wordBar.innerHTML = underscores + ' <sup class="word-length">(' + len + ')</sup>';
    } else {
      wordBar.textContent = state.myWord || '';
    }
  }

  function updateGameTurn(data) {
    updateGamePlayerList();
    const banner = $('#turn-banner');
    const bannerText = $('#turn-banner-text');

    const player = state.players.find((p) => p.id === data.playerId);
    const playerName = player ? player.name : '???';

    banner.style.display = '';
    if (data.playerId === state.myId) {
      bannerText.textContent = 'Your Turn — you are drawing!';
      DrawCanvas.enableDrawing();
      $('#draw-tools').style.display = '';
      AudioEngine.playDing();
    } else {
      DrawCanvas.disableDrawing();
      if (state.currentPhase === 'drawing') $('#draw-tools').style.display = 'none';
      bannerText.textContent = playerName + ' is drawing now';
    }
  }

  function updateGamePlayerList() {
    ['g-players', 'g-players-mobile'].forEach((id) => {
      const container = document.getElementById(id);
      if (!container) return;
      UI.renderPlayerList(container, state.players, {
        currentTurnId: state.currentTurnId,
        myId: state.myId,
        isHost: false,
      });
    });
  }

  // ── Voting (inline in game screen) ───────────────────────
  function showEjectedOverlay(visible) {
    const overlay = $('#ejected-overlay');
    if (overlay) overlay.style.display = visible ? '' : 'none';
  }

  function hideAllBottomBars() {
    const drawTools = $('#draw-tools');
    if (drawTools) drawTools.style.display = 'none';
    const discTools = $('#disc-tools');
    if (discTools) discTools.style.display = 'none';
    const voteTools = $('#vote-tools');
    if (voteTools) voteTools.style.display = 'none';
  }

  function showInlineVoting(data) {
    state.selectedVote = null;
    state.votes = {};
    data.voted.forEach((id) => { state.votes[id] = true; });
    const votePlayers = data.players;
    const container = $('#vote-cards-inline');

    renderInlineVoteCards(container, votePlayers, (playerId) => {
      state.selectedVote = playerId;
      $('#btn-confirm-vote-inline').disabled = false;
    });

    $('#btn-confirm-vote-inline').disabled = true;
    $('#btn-skip-vote-inline').disabled = false;
    $('#btn-confirm-vote-inline').onclick = () => {
      if (state.selectedVote) {
        state.socket.emit('cast-vote', { targetId: state.selectedVote });
        UI.toast('Vote cast! Waiting for others...', 'info');
        disableInlineVoteUI();
      }
    };

    $('#btn-skip-vote-inline').onclick = () => {
      state.socket.emit('cast-vote', { targetId: 'skip' });
      UI.toast('Vote cast! Waiting for others...', 'info');
      disableInlineVoteUI();
    };

    // Show snipe button for imposter in classic mode
    const isImposter = state.myRole === 'imposter';
    const isClassic = state.settings.mode === 'classic';
    const snipeBtn = $('#btn-snipe');
    if (isImposter && isClassic && !data.snipeUsed) {
      snipeBtn.style.display = '';
      snipeBtn.onclick = () => showSnipeDialog();
    } else {
      snipeBtn.style.display = 'none';
    }

    if (state.votes[state.myId]) disableInlineVoteUI();
    updateInlineVoteCount();
  }

  function renderInlineVoteCards(container, players, onselect) {
    container.innerHTML = '';
    players.forEach((p) => {
      const card = UI.el('button', 'vote-card-inline');
      card.disabled = p.id === state.myId;
      card.setAttribute('aria-pressed', 'false');

      const avatar = UI.el('div', 'vci-avatar', (p.name || '?')[0].toUpperCase());
      avatar.style.background = UI.getPlayerColor(p.id);
      const name = UI.el('span', 'vci-name', UI.escapeHtml(p.name));

      card.appendChild(avatar);
      card.appendChild(name);

      card.onclick = () => {
        UI.press(container.querySelectorAll('.vote-card-inline'), card);
        onselect(p.id);
      };

      container.appendChild(card);
    });
  }

  function disableInlineVoteUI() {
    $('#btn-confirm-vote-inline').disabled = true;
    $('#btn-skip-vote-inline').disabled = true;
    document.querySelectorAll('.vote-card-inline').forEach((c) => { c.disabled = true; });
    const snipeBtn = $('#btn-snipe');
    if (snipeBtn) snipeBtn.style.display = 'none';
  }

  function updateInlineVoteCount() {
    const el = $('#vote-count-inline');
    if (!el) return;
    const total = state.players.filter((p) => !p.isEjected && !p.hasLeft).length;
    const voted = Object.keys(state.votes).length;
    el.textContent = voted + ' / ' + total + ' voted';
  }

  // ── Snipe (Word Guess during voting) ────────────────────
  function removeSnipeOverlay() {
    if (state.snipeTimerHandle) {
      clearInterval(state.snipeTimerHandle);
      state.snipeTimerHandle = null;
    }
    document.querySelectorAll('.snipe-overlay').forEach((el) => el.remove());
  }

  function showSnipeDialog(opts) {
    opts = opts || {};
    removeSnipeOverlay();
    const title = opts.title || 'Snipe the Word!';
    const subtitle = opts.subtitle || 'Guess the word to win. You have one attempt.';
    const btnText = opts.btnText || 'Snipe!';
    const emitEvent = opts.emitEvent || 'snipe';
    const overlay = UI.el('div', 'snipe-overlay');
    const inner = UI.el('div', 'snipe-dialog glass');
    inner.setAttribute('role', 'dialog');
    inner.setAttribute('aria-modal', 'true');
    inner.setAttribute('aria-label', title);
    inner.innerHTML = '<img src="/logo/draw-mafia-logo-nobg.png" alt="" class="screen-icon-logo"><h3>' + title + '</h3><p>' + subtitle + '</p>';

    let timerWrap = null;
    if (opts.duration) {
      timerWrap = UI.el('div', 'guess-timer-wrap');
      timerWrap.innerHTML = '<div class="guess-timer-bar"><div class="guess-timer-fill"></div></div><span class="guess-timer-text"></span><p class="guess-timer-status" style="display:none">Time\'s up!</p>';
      inner.appendChild(timerWrap);
    }

    const inputWrap = UI.el('div', 'snipe-input-wrap');
    const input = UI.el('input', 'input snipe-input');
    input.type = 'text';
    input.placeholder = 'Type your guess...';
    input.setAttribute('aria-label', 'Your guess');
    input.maxLength = 50;
    input.autocomplete = 'off';
    const submitBtn = UI.el('button', 'btn btn-danger', btnText);
    inputWrap.appendChild(input);
    inputWrap.appendChild(submitBtn);
    inner.appendChild(inputWrap);
    overlay.appendChild(inner);
    document.body.appendChild(overlay);

    setTimeout(() => input.focus(), 100);

    function closeDialog() {
      if (state.snipeTimerHandle) {
        clearInterval(state.snipeTimerHandle);
        state.snipeTimerHandle = null;
      }
      overlay.remove();
    }

    function submit() {
      const guess = input.value.trim();
      if (guess) {
        state.socket.emit(emitEvent, { guess });
        closeDialog();
        UI.toast(opts.successToast || 'Submitted!', 'info');
      }
    }

    submitBtn.onclick = submit;
    input.onkeydown = (e) => { if (e.key === 'Enter') submit(); };

    // A caught imposter has no way to open this again, so it stays until they answer.
    if (!opts.duration) {
      const cancelBtn = UI.el('button', 'btn btn-ghost', 'Cancel');
      cancelBtn.onclick = closeDialog;
      inner.appendChild(cancelBtn);
      overlay.onclick = (e) => { if (e.target === overlay) closeDialog(); };
      overlay.onkeydown = (e) => { if (e.key === 'Escape') closeDialog(); };
    }

    if (opts.duration) {
      const fillEl = timerWrap.querySelector('.guess-timer-fill');
      const textEl = timerWrap.querySelector('.guess-timer-text');
      const statusEl = timerWrap.querySelector('.guess-timer-status');
      const total = opts.duration * 1000;
      const start = Date.now() - (opts.duration - opts.timeLeft) * 1000;
      const tick = () => {
        const elapsed = Date.now() - start;
        if (elapsed >= total) {
          clearInterval(state.snipeTimerHandle);
          state.snipeTimerHandle = null;
          UI.updateTimer(fillEl, textEl, total, total);
          input.disabled = true;
          submitBtn.disabled = true;
          if (statusEl) statusEl.style.display = '';
          return;
        }
        UI.updateTimer(fillEl, textEl, elapsed, total);
      };
      tick();
      state.snipeTimerHandle = setInterval(tick, 100);
    }
  }

  function showWordGuess(data) {
    AudioEngine.playReveal();

    if (state.myId === data.imposterId) {
      showSnipeDialog({
        title: 'Guess the Word!',
        subtitle: 'You\'ve been caught! Guess the word to stay in the game. You have one attempt.',
        btnText: 'Guess',
        emitEvent: 'guess-word',
        successToast: 'Word guessed!',
        duration: data.duration,
        timeLeft: data.timeLeft === undefined ? data.duration : data.timeLeft,
      });
    } else {
      UI.toast('The imposter has been caught! They get to guess the word...', 'info');
    }
  }

  // ── Results ───────────────────────────────────────────────
  function showResults(data) {
    removeSnipeOverlay();
    showScreen('results');

    const title = $('#res-title');
    const survived = data.result === 'survived';
    const artistsWin = data.result === 'caught' || data.result === 'imposter-disconnected';
    const wrongVote = data.result === 'wrong-vote';
    const hadGuess = state.settings.mode === 'classic';
    if (survived) {
      title.textContent = 'No One Ejected';
      title.className = 'res-title neutral';
    } else if (wrongVote) {
      title.textContent = 'Wrong Person Voted Out!';
      title.className = 'res-title lose';
    } else if (data.result === 'artists-left') {
      title.textContent = 'Not Enough Artists Left!';
      title.className = 'res-title lose';
    } else if (data.result === 'caught' && hadGuess) {
      title.textContent = 'Imposter Failed to Guess!';
      title.className = 'res-title win';
    } else if (data.result === 'word-guessed') {
      title.textContent = 'Imposter Guessed the Word!';
      title.className = 'res-title lose';
    } else {
      title.textContent = artistsWin ? 'Artists Win!' : 'Imposter Wins!';
      title.className = 'res-title ' + (artistsWin ? 'win' : 'lose');
    }

    if (!data.gameOver) {
      if (survived) AudioEngine.playDing();
      else if (wrongVote) AudioEngine.playLoseBuzzer();
      else if (artistsWin) AudioEngine.playWinFanfare();
      else AudioEngine.playLoseBuzzer();
    }

    if (data.gameOver) {
      state.lastGameOutcome = {
        winner: data.winner || null,
        result: data.result,
        viaSnipe: data.viaSnipe === true,
      };
    } else {
      state.lastGameOutcome = null;
    }

    const resSnipeNote = $('#res-snipe-note');
    if (resSnipeNote) {
      resSnipeNote.style.display = data.snipeMissed ? '' : 'none';
    }

    const imposterNames = (data.imposters || []).map((id) => {
      const p = state.players.find((pl) => pl.id === id);
      return p ? p.name : id;
    });
    // Until the game is over the server keeps these to itself.
    const resImposter = $('#res-imposter');
    resImposter.style.display = data.gameOver ? '' : 'none';
    resImposter.querySelector('strong').textContent = imposterNames.join(', ');

    const resWord = $('#res-word');
    resWord.style.display = data.gameOver ? '' : 'none';
    resWord.querySelector('strong').textContent = data.word || '';

    $('#res-details').style.display = data.gameOver || data.snipeMissed ? '' : 'none';

    if (data.gameOver && data.imposterWord && state.settings.mode === 'blind') {
      const resBlind = $('#res-blind');
      if (resBlind) {
        resBlind.style.display = '';
        const strong = resBlind.querySelector('strong');
        if (strong) strong.textContent = data.imposterWord;
      }
    } else {
      const resBlind = $('#res-blind');
      if (resBlind) resBlind.style.display = 'none';
    }

    if (data.scores) {
      state.players.forEach((p) => {
        if (data.scores[p.id] !== undefined) p.score = data.scores[p.id];
      });
    }

    // ── Vote breakdown ──
    const resVotesEl = $('#res-votes');
    const votesList = $('#res-votes-list');
    if (resVotesEl && votesList && data.votes && Object.keys(data.votes).length > 0) {
      votesList.innerHTML = '';
      Object.keys(data.votes).forEach((voterId) => {
        const targetId = data.votes[voterId];
        const voter = state.players.find((p) => p.id === voterId);
        const target = state.players.find((p) => p.id === targetId);
        const row = UI.el('div', 'res-vote-row');
        const voterSpan = UI.el('span', 'voter', UI.escapeHtml(voter ? voter.name : voterId));
        let targetSpan;
        if (targetId === '__skip__') {
          targetSpan = UI.el('span', 'target skip', 'Skipped');
        } else {
          targetSpan = UI.el('span', 'target', UI.escapeHtml(target ? target.name : targetId));
        }
        row.appendChild(voterSpan);
        row.appendChild(targetSpan);
        votesList.appendChild(row);
      });
      resVotesEl.style.display = '';
    } else if (resVotesEl) {
      resVotesEl.style.display = 'none';
    }

    const scoreContainer = $('#res-scores');
    scoreContainer.innerHTML = '';
    if (data.gameOver && data.roundScores) {
      Object.keys(data.roundScores).forEach((id) => {
        const p = state.players.find((pl) => pl.id === id);
        const name = p ? p.name : id;
        const change = data.roundScores[id];
        const row = UI.el('div', 'res-score-row');
        row.appendChild(UI.el('span', 'rs-name', UI.escapeHtml(name)));
        row.appendChild(UI.el('span', 'rs-change ' + (change >= 0 ? 'pos' : 'neg'),
          (change >= 0 ? '+' : '') + change));
        scoreContainer.appendChild(row);
      });
    }

    let remaining = Math.ceil(data.transitionDelay);
    const countEl = $('#res-next-count');
    const resNextEl = $('#res-next');
    if (resNextEl) {
      const prefix = data.gameOver ? 'Game Over in ' : 'Next round in ';
      if (countEl) {
        countEl.textContent = remaining;
        resNextEl.innerHTML = prefix + '<span id="res-next-count">' + remaining + '</span>s...';
      } else {
        resNextEl.textContent = prefix + remaining + 's...';
      }
    }

    clearUITimer();
    state.uiTimerHandle = setInterval(() => {
      remaining--;
      const el = $('#res-next-count');
      if (el) el.textContent = remaining;
      if (remaining <= 0) clearUITimer();
    }, 1000);
  }

  // ── Game End Announce ─────────────────────────────────────
  function showAnnounce(data) {
    if (state.announceTimer) {
      clearTimeout(state.announceTimer);
      state.announceTimer = null;
    }

    const outcome = state.lastGameOutcome;
    state.lastGameOutcome = null; // announced once, not again after a reconnect
    if (!outcome || !outcome.winner) {
      showGameOver(data, true);
      return;
    }

    const artistsWon = outcome.winner === 'artists';
    showScreen('announce');

    const titleEl = $('#announce-title');
    const reasonEl = $('#announce-reason');
    titleEl.textContent = artistsWon ? 'Artists Won!' : 'Imposter Won!';
    titleEl.className = 'announce-title ' + (artistsWon ? 'win' : 'lose');

    let reason = 'The game is over!';
    switch (outcome.result) {
      case 'caught':
        reason = 'Caught the imposter!';
        break;
      case 'word-guessed':
        reason = outcome.viaSnipe
          ? 'The imposter sniped the word!'
          : 'The imposter guessed the word!';
        break;
      case 'wrong-vote':
        reason = 'An artist was voted out!';
        break;
      case 'artists-left':
        reason = 'Too many artists left the game!';
        break;
      case 'imposter-disconnected':
        reason = 'The imposter disconnected!';
        break;
      case 'survived':
        reason = 'The imposter survived all rounds!';
        break;
      default:
        reason = 'The game is over!';
    }
    reasonEl.textContent = reason;

    AudioEngine.playWinFanfare();

    state.announceTimer = setTimeout(() => {
      state.announceTimer = null;
      showGameOver(data, true);
    }, 4000);
  }

  // ── Game Over ─────────────────────────────────────────────
  function showGameOver(data, skipAudio) {
    showScreen('gameover');
    UI.renderScoreboard($('#final-board'), data.finalScores || []);

    const lbSection = $('#leaderboard-section');
    const lbBoard = $('#leaderboard-board');
    if (data.leaderboard && data.leaderboard.length > 0) {
      lbSection.style.display = '';
      UI.renderLeaderboard(lbBoard, data.leaderboard);
    } else {
      lbSection.style.display = 'none';
    }

    const btnAgain = $('#btn-again');
    btnAgain.textContent = 'Play Again';
    btnAgain.disabled = false;
    btnAgain.onclick = () => {
      state.socket.emit('play-again');
      showWaitingForOthers();
    };

    const playAgainStatus = $('#play-again-status');
    if (playAgainStatus) playAgainStatus.textContent = '';

    if (!skipAudio) AudioEngine.playWinFanfare();
  }

  function showWaitingForOthers() {
    const btnAgain = $('#btn-again');
    btnAgain.disabled = true;
    btnAgain.textContent = 'Waiting for others...';
  }

  let playAgainTimerInterval = null;

  // Returns the seconds left before everyone who is in goes back to the lobby.
  function updatePlayAgainStatus(playAgainPlayers, deadline) {
    const remaining = deadline ? Math.max(0, Math.ceil((deadline - Date.now()) / 1000)) : 0;
    const statusEl = $('#play-again-status');
    if (!statusEl) return remaining;
    const clicked = playAgainPlayers.length;
    const iClicked = playAgainPlayers.includes(state.myId);
    let text = clicked + ' / ' + state.players.length + ' ready' + (iClicked ? ' (you)' : '');
    if (deadline) {
      if (remaining > 0) text += ' — auto-start in ' + remaining + 's';
      else text += ' — starting...';
    }
    statusEl.textContent = text;
    return remaining;
  }

  function startPlayAgainTimer(playAgainPlayers, deadline) {
    if (playAgainTimerInterval) clearInterval(playAgainTimerInterval);
    playAgainTimerInterval = null;
    if (!deadline) return;
    playAgainTimerInterval = setInterval(() => {
      const remaining = updatePlayAgainStatus(playAgainPlayers, deadline);
      if (remaining <= 0 && playAgainTimerInterval) {
        clearInterval(playAgainTimerInterval);
        playAgainTimerInterval = null;
      }
    }, 1000);
  }

  // ── Timer ─────────────────────────────────────────────────
  // Both in seconds. There is less time left than usual if we join in halfway.
  function startTimer(prefix, duration, timeLeft = duration) {
    clearUITimer();
    const fill = document.getElementById(prefix + '-timer-fill');
    const text = document.getElementById(prefix + '-timer-text');
    if (!fill || !text) return;

    state.timerStart = Date.now() - (duration - timeLeft) * 1000;
    state.timerDuration = duration * 1000;

    UI.updateTimer(fill, text, Date.now() - state.timerStart, state.timerDuration);

    state.uiTimerHandle = setInterval(() => {
      const elapsed = Date.now() - state.timerStart;
      UI.updateTimer(fill, text, elapsed, state.timerDuration);

      const remaining = state.timerDuration - elapsed;
      if (remaining <= 5000 && remaining > 0 && Math.ceil(remaining / 1000) !== Math.ceil((remaining + 100) / 1000)) {
        AudioEngine.playTick();
      }
      if (remaining <= 0) {
        clearUITimer();
        DrawCanvas.flushCurrentStroke();
      }
    }, 100);
  }

  function clearUITimer() {
    if (state.uiTimerHandle) {
      clearInterval(state.uiTimerHandle);
      state.uiTimerHandle = null;
    }
  }

  // ── State reset ───────────────────────────────────────────
  function resetHomeButtons() {
    $('#btn-create').disabled = false;
    $('#btn-create').textContent = 'Create Room';
    $('#btn-join').disabled = false;
    $('#btn-join').textContent = 'Join';
  }

  function resetState() {
    forgetSeat(state.reconnectToken);
    removeSnipeOverlay();
    resetHomeButtons();
    state.myId = null;
    state.roomCode = null;
    state.isHost = false;
    state.players = [];
    state.settings = {};
    state.myRole = null;
    state.myWord = null;
    state.myWordLength = 0;
    state.category = null;
    state.isOut = false;
    showEjectedOverlay(false);
    state.currentPhase = null;
    state.currentTurnId = null;
    state.votes = {};
    state.selectedVote = null;
    state.roomState = 'lobby';
    state.reconnectToken = null;
    state.codeRevealed = false;
    state.lastGameOutcome = null;
    if (state.announceTimer) { clearTimeout(state.announceTimer); state.announceTimer = null; }
    clearUITimer();
  }

  // ── Wire up UI ────────────────────────────────────────────
  function wireUI() {
    // Home
    $('#btn-create').onclick = () => {
      const name = $('#input-name').value.trim();
      if (!name) { UI.toast('Enter your name', 'error'); return; }
      state.myName = name;
      browserStore.set(NAME_KEY, name);
      AudioEngine.init();
      const btn = $('#btn-create');
      btn.disabled = true;
      btn.textContent = 'Creating...';
      state.socket.emit('create-room', { playerName: name });
    };

    $('#btn-join').onclick = () => {
      const name = $('#input-name').value.trim();
      const code = $('#input-code').value.trim();
      if (!name) { UI.toast('Enter your name', 'error'); return; }
      if (!code) { UI.toast('Enter room code', 'error'); return; }
      state.myName = name;
      browserStore.set(NAME_KEY, name);
      AudioEngine.init();
      const btn = $('#btn-join');
      btn.disabled = true;
      btn.textContent = 'Joining...';
      state.socket.emit('join-room', { roomCode: code, playerName: name });
    };

    $('#input-code').onkeydown = (e) => { if (e.key === 'Enter') $('#btn-join').click(); };
    $('#input-name').onkeydown = (e) => { if (e.key === 'Enter') $('#btn-create').click(); };

    // Lobby
    $('#btn-copy').onclick = () => {
      if (!state.roomCode) return;
      // There is no clipboard on plain http, for example when playing over a local network.
      const copied = navigator.clipboard
        ? navigator.clipboard.writeText(state.roomCode)
        : Promise.reject();
      copied
        .then(() => UI.toast('Room code copied!', 'success'))
        .catch(() => UI.toast(state.roomCode, 'info'));
    };

    $('#btn-reveal-code').onclick = () => {
      state.codeRevealed = !state.codeRevealed;
      updateLobbyCodeDisplay();
    };

    $('#btn-start').onclick = () => {
      const btn = $('#btn-start');
      if (btn) btn.disabled = true;
      state.socket.emit('start-game');
    };

    $('#btn-ready').onclick = () => {
      state.socket.emit('toggle-ready');
    };

    $('#btn-leave').onclick = () => {
      if (state.players.length > 1) {
        if (!confirm('Are you sure you want to leave the room?')) return;
      }
      state.socket.emit('leave-room');
      resetState();
      showScreen('home');
    };

    // Chat (lobby)
    const chatLobby = () => {
      const input = $('#chat-in-lobby');
      const msg = input.value.trim();
      if (msg) { state.socket.emit('chat-message', { message: msg }); input.value = ''; }
    };
    $('#btn-chat-lobby').onclick = chatLobby;
    $('#chat-in-lobby').onkeydown = (e) => { if (e.key === 'Enter') chatLobby(); };

    // Chat (game)
    const sendGameChat = (input) => {
      const msg = input.value.trim();
      if (!msg) return;
      if (state.isOut) {
        UI.toast('You were voted out, so you can only watch', 'info');
        return;
      }
      state.socket.emit('chat-message', { message: msg });
      input.value = '';
    };
    const chatGameFn = () => sendGameChat($('#chat-in-game'));
    $('#btn-chat-game').onclick = chatGameFn;
    $('#chat-in-game').onkeydown = (e) => { if (e.key === 'Enter') chatGameFn(); };

    // Mobile chat (game)
    const chatGameMobile = () => sendGameChat($('#chat-in-game-mobile'));
    $('#btn-chat-game-mobile').onclick = chatGameMobile;
    $('#chat-in-game-mobile').onkeydown = (e) => { if (e.key === 'Enter') chatGameMobile(); };

    // Mobile overlay toggles
    $('#btn-mobile-players').onclick = () => {
      const overlay = $('#mobile-players-overlay');
      if (overlay) overlay.style.display = overlay.style.display === 'none' ? '' : 'none';
    };
    $('#btn-close-mobile-players').onclick = () => {
      const overlay = $('#mobile-players-overlay');
      if (overlay) overlay.style.display = 'none';
    };
    $('#btn-mobile-chat').onclick = () => {
      const overlay = $('#mobile-chat-overlay');
      if (overlay) overlay.style.display = overlay.style.display === 'none' ? '' : 'none';
    };
    $('#btn-close-mobile-chat').onclick = () => {
      const overlay = $('#mobile-chat-overlay');
      if (overlay) overlay.style.display = 'none';
    };

    // Drawing tools
    $('#btn-eraser').onclick = () => DrawCanvas.setTool('eraser');
    $('#btn-undo').onclick = () => {
      DrawCanvas.undoLastStroke();
      state.socket.emit('undo-stroke');
    };
    $('#btn-done').onclick = () => state.socket.emit('done-drawing');

    $('#pick-color').oninput = (e) => DrawCanvas.setColor(e.target.value);

    const sizeButtons = document.querySelectorAll('.btn-size');
    sizeButtons.forEach((btn) => {
      btn.onclick = () => {
        UI.press(sizeButtons, btn);
        DrawCanvas.setSize(Number(btn.dataset.size));
      };
    });

    DrawCanvas.onStroke((stroke) => state.socket.emit('draw', stroke));
    DrawCanvas.onDrawStart((data) => state.socket.emit('draw-start', data));
    DrawCanvas.onDrawPoints((data) => state.socket.emit('draw-points', data));
    DrawCanvas.onDrawEnd((data) => state.socket.emit('draw-end', data));

    // Mute
    const toggleMute = () => {
      const muted = AudioEngine.toggleMute();
      $('#btn-mute').textContent = muted ? '🔇' : '🔊';
      $('#btn-mute').setAttribute('aria-pressed', String(muted));
      browserStore.set(MUTED_KEY, muted);
    };
    $('#btn-mute').onclick = () => {
      AudioEngine.init();
      toggleMute();
    };
    if (browserStore.get(MUTED_KEY) === 'true') toggleMute();

    document.addEventListener('keydown', (e) => {
      if (e.key === '/' && state.currentScreen === 'game') {
        const input = $('#chat-in-game');
        if (input && document.activeElement !== input) {
          e.preventDefault();
          input.focus();
        }
      }
    });

    window.addEventListener('beforeunload', (e) => {
      if (state.roomState === 'playing') { e.preventDefault(); e.returnValue = ''; }
    });
  }

  // ── Init ──────────────────────────────────────────────────
  function init() {
    UI.initParticles();
    DrawCanvas.init(document.getElementById('draw-canvas'));
    connectSocket();
    wireUI();
    $('#input-name').value = browserStore.get(NAME_KEY) || '';
    showScreen('home');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
