/*
 * MathLocker – application logic
 *
 * This script provides the core functionality for the MathLocker app. It
 * generates arithmetic and word problems appropriate for young
 * learners, accepts answers, checks correctness and allows parents to
 * configure difficulty settings or bypass the lock screen using a PIN.
 */

(() => {
  // Default settings used when none are stored in localStorage. Parents
  // can adjust these values in the settings panel. Number range defines
  // the maximum integer used in generated problems.
  const defaultSettings = {
    pin: '1234',
    email: '',
    operations: {
      addition: true,
      subtraction: true,
      multiplication: false,
      word: false,
    },
    numberRange: 10,
  };

  // Retrieve settings from localStorage or initialise with defaults.
  function loadSettings() {
    const stored = localStorage.getItem('mathLockerSettings');
    try {
      if (stored) {
        const parsed = JSON.parse(stored);
        return Object.assign({}, defaultSettings, parsed, {
          operations: Object.assign({}, defaultSettings.operations, parsed.operations || {}),
        });
      }
    } catch (e) {
      console.warn('Failed to parse settings; falling back to defaults.', e);
    }
    return { ...defaultSettings };
  }

  // Persist settings to localStorage.
  function saveSettings(settings) {
    localStorage.setItem('mathLockerSettings', JSON.stringify(settings));
  }

  let settings = loadSettings();
  let currentChallenge = null;

  // Utility function to pick a random integer between 0 and max (inclusive).
  function randInt(max) {
    return Math.floor(Math.random() * (max + 1));
  }

  // Generate a new challenge object based on enabled operations and difficulty.
  function generateChallenge() {
    // Build a list of enabled operation keys.
    const ops = Object.keys(settings.operations).filter((op) => settings.operations[op]);
    // Fallback: if no operation is enabled, default to addition.
    if (ops.length === 0) {
      ops.push('addition');
    }
    const op = ops[randInt(ops.length - 1)];
    const range = parseInt(settings.numberRange, 10) || 10;
    let question, answer;

    switch (op) {
      case 'addition': {
        const a = randInt(range);
        const b = randInt(range);
        question = `${a} + ${b}`;
        answer = a + b;
        break;
      }
      case 'subtraction': {
        const a = randInt(range);
        const b = randInt(a); // ensure non‑negative result
        question = `${a} − ${b}`;
        answer = a - b;
        break;
      }
      case 'multiplication': {
        // Limit multiplication to smaller factors for younger children
        const a = randInt(Math.min(range, 12));
        const b = randInt(Math.min(range, 12));
        question = `${a} × ${b}`;
        answer = a * b;
        break;
      }
      case 'word': {
        // Pick among several word problem templates.
        const templateIndex = randInt(2);
        if (templateIndex === 0) {
          const cookies = randInt(range) + 5; // ensure at least 5
          const giveJohn = randInt(Math.min(4, cookies));
          const giveMay = randInt(Math.min(3, cookies - giveJohn));
          question = `Tom had ${cookies} cookies, gave ${giveJohn} to John and ${giveMay} to May. How many are left?`;
          answer = cookies - giveJohn - giveMay;
        } else if (templateIndex === 1) {
          const marbles = randInt(range) + 2;
          const received = randInt(range);
          question = `Lisa has ${marbles} marbles and gets ${received} more. How many marbles does she have now?`;
          answer = marbles + received;
        } else {
          const birds = randInt(range) + 3;
          const flew = randInt(Math.min(3, birds));
          question = `There are ${birds} birds on a tree, and ${flew} fly away. How many birds are left?`;
          answer = birds - flew;
        }
        break;
      }
    }
    return { question, answer };
  }

  // Update the lock screen with a new problem.
  function displayChallenge() {
    currentChallenge = generateChallenge();
    document.getElementById('question').textContent = `${currentChallenge.question} = ?`;
    document.getElementById('answerInput').value = '';
    document.getElementById('feedback').textContent = '';
  }

  // Show a screen by id and hide others.
  function showScreen(screenId) {
    const screens = document.querySelectorAll('.screen');
    screens.forEach((el) => {
      if (el.id === screenId) {
        el.classList.remove('hidden');
      } else {
        el.classList.add('hidden');
      }
    });
  }

  // Verify the answer typed by the child.
  function handleSubmit() {
    const input = document.getElementById('answerInput');
    const feedback = document.getElementById('feedback');
    const raw = input.value.trim();
    // Accept numeric answers only; parse as float to handle word problems if fractional answers are needed.
    const userAnswer = parseFloat(raw);
    if (raw === '' || Number.isNaN(userAnswer)) {
      feedback.textContent = 'Please enter a number.';
      feedback.style.color = 'var(--color-primary)';
      return;
    }
    if (Math.abs(userAnswer - currentChallenge.answer) < 0.0001) {
      // Correct answer!
      feedback.textContent = '';
      showScreen('unlockedScreen');
    } else {
      feedback.textContent = 'Oops! Try again.';
      feedback.style.color = 'var(--color-primary)';
      // Shake animation: briefly translate the challenge container
      const container = document.getElementById('challengeContainer');
      container.classList.add('shake');
      setTimeout(() => container.classList.remove('shake'), 500);
    }
  }

  // CSS class for shake effect; inserted dynamically to avoid global CSS pollution.
  function injectShakeAnimation() {
    const style = document.createElement('style');
    style.textContent = `@keyframes shake { 0% { transform: translateX(0); } 25% { transform: translateX(-5px); } 50% { transform: translateX(5px); } 75% { transform: translateX(-5px); } 100% { transform: translateX(0); } }\n.shake { animation: shake 0.5s; }`;
    document.head.appendChild(style);
  }

  // Handle unlocking via PIN from bypass screen.
  function handlePinSubmit() {
    const pinInput = document.getElementById('pinInput');
    const pinFeedback = document.getElementById('pinFeedback');
    const entered = pinInput.value.trim();
    if (entered === settings.pin) {
      pinFeedback.textContent = '';
      // If the user reached the bypass screen from lock screen, show unlocked; if from settings button, open settings.
      if (pinSubmitMode === 'unlock') {
        showScreen('unlockedScreen');
      } else if (pinSubmitMode === 'settings') {
        populateSettingsForm();
        showScreen('settingsScreen');
      }
      pinInput.value = '';
    } else {
      pinFeedback.textContent = 'Incorrect PIN.';
    }
  }

  // Keep track of context for PIN submission (unlock vs settings) to determine next screen.
  let pinSubmitMode = 'unlock';

  // Populate the settings form with the current settings so parents can modify them.
  function populateSettingsForm() {
    const form = document.getElementById('settingsForm');
    // Set checkbox values
    form.addition.checked = !!settings.operations.addition;
    form.subtraction.checked = !!settings.operations.subtraction;
    form.multiplication.checked = !!settings.operations.multiplication;
    form.word.checked = !!settings.operations.word;
    form.range.value = String(settings.numberRange);
    form.newPin.value = '';
    form.email.value = settings.email || '';
    document.getElementById('settingsFeedback').textContent = '';
  }

  // Save changes made in the settings form.
  function handleSettingsSave(event) {
    event.preventDefault();
    const form = event.target;
    // Build new settings object by copying current settings.
    const newSettings = { ...settings };
    newSettings.operations = {
      addition: form.addition.checked,
      subtraction: form.subtraction.checked,
      multiplication: form.multiplication.checked,
      word: form.word.checked,
    };
    newSettings.numberRange = parseInt(form.range.value, 10);
    // Update PIN only if a new one has been entered.
    if (form.newPin.value.trim() !== '') {
      newSettings.pin = form.newPin.value.trim();
    }
    newSettings.email = form.email.value.trim();
    settings = newSettings;
    saveSettings(settings);
    // Provide feedback and return to lock screen
    const feedback = document.getElementById('settingsFeedback');
    feedback.style.color = 'var(--color-success)';
    feedback.textContent = 'Settings saved!';
    // After a short delay, return to lock screen with a new challenge.
    setTimeout(() => {
      showScreen('lockScreen');
      displayChallenge();
    }, 800);
  }

  // Send a recovery email (simulated).
  function handleRecovery() {
    if (!settings.email) {
      // Ask the user to set an email first.
      document.getElementById('pinFeedback').textContent = 'No recovery email set in settings.';
      return;
    }
    const recoveryMessage = document.getElementById('recoveryMessage');
    recoveryMessage.textContent = `An email with PIN reset instructions has been sent to ${settings.email}.`;
    showScreen('recoveryScreen');
  }

  // Initialise event listeners and load the first challenge.
  function init() {
    injectShakeAnimation();
    // Lock screen events
    document.getElementById('submitAnswer').addEventListener('click', handleSubmit);
    document.getElementById('bypassBtn').addEventListener('click', () => {
      pinSubmitMode = 'unlock';
      document.getElementById('pinFeedback').textContent = '';
      showScreen('bypassScreen');
    });

    // Unlocked screen events
    document.getElementById('newChallengeBtn').addEventListener('click', () => {
      showScreen('lockScreen');
      displayChallenge();
    });

    // Bypass screen events
    document.getElementById('pinSubmitBtn').addEventListener('click', handlePinSubmit);
    document.getElementById('settingsBtn').addEventListener('click', () => {
      pinSubmitMode = 'settings';
      document.getElementById('pinFeedback').textContent = '';
      // We still need to verify the PIN; the user will press Unlock.
    });
    document.getElementById('forgotPinBtn').addEventListener('click', handleRecovery);
    document.getElementById('backToLockBtn').addEventListener('click', () => {
      showScreen('lockScreen');
      displayChallenge();
    });

    // Settings screen events
    document.getElementById('settingsForm').addEventListener('submit', handleSettingsSave);
    document.getElementById('settingsBackBtn').addEventListener('click', () => {
      showScreen('lockScreen');
      displayChallenge();
    });

    // Recovery screen events
    document.getElementById('recoveryBackBtn').addEventListener('click', () => {
      showScreen('lockScreen');
      displayChallenge();
    });

    // Start with the lock screen
    showScreen('lockScreen');
    displayChallenge();
  }

  // Kick off the application after DOM is ready
  if (document.readyState !== 'loading') {
    init();
  } else {
    document.addEventListener('DOMContentLoaded', init);
  }
})();