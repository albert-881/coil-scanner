// "Read number" button: last resort when a barcode won't scan.
// Takes a picture from the camera, reads the printed text, and puts the best coil number
// into the "type coil number" box. The worker checks it and taps Look up / Add as usual.
// Needs offline-data.js loaded first (uses the saved coil list to pick the right number).

const OCR_LIBRARY = "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js";
const OCR_MIN_LENGTH = 5;   // ignore shorter text (weights, dates, etc.)
const OCR_MAX_WIDTH = 1600; // shrink big camera pictures so reading is faster

// Characters the reader often mixes up. Swapping these counts as a small mistake.
const OCR_LOOKALIKES = [["0", "O"], ["0", "D"], ["0", "Q"], ["1", "I"], ["1", "L"], ["5", "S"],
                        ["8", "B"], ["2", "Z"], ["6", "G"], ["4", "A"], ["7", "T"]];

let ocrWorker = null;

function ocrLoadLibrary() {
  if (window.Tesseract) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = OCR_LIBRARY;
    s.onload = resolve;
    s.onerror = () => reject(new Error("Couldn't load the text reader. Check signal and try again."));
    document.head.appendChild(s);
  });
}

async function ocrGetWorker() {
  if (ocrWorker) return ocrWorker;
  await ocrLoadLibrary();
  const worker = await Tesseract.createWorker("eng", 1); // 1 = newer, more accurate engine
  await worker.setParameters({
    tessedit_char_whitelist: "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
    tessedit_pageseg_mode: "11", // labels: scattered bits of text, not a paragraph
  });
  ocrWorker = worker;
  return worker;
}

// Grab what the camera is showing right now, in black and white.
function ocrGrabFrame() {
  const video = document.querySelector("#reader video");
  if (!video || !video.videoWidth) return null;
  const scale = Math.min(1, OCR_MAX_WIDTH / video.videoWidth);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(video.videoWidth * scale);
  canvas.height = Math.round(video.videoHeight * scale);
  const ctx = canvas.getContext("2d");
  ctx.filter = "grayscale(1) contrast(1.4)";
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
  return canvas;
}

function ocrIsLookalike(a, b) {
  return OCR_LOOKALIKES.some(([x, y]) => (a === x && b === y) || (a === y && b === x));
}

// How different two same-length strings are. Lookalike swaps count 0.5, other swaps count 1.
function ocrDistance(a, b) {
  if (a.length !== b.length) return Infinity;
  let d = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) d += ocrIsLookalike(a[i], b[i]) ? 0.5 : 1;
  }
  return d;
}

// Turn the reader's words into possible coil numbers.
function ocrCandidates(words) {
  const parts = words.map((w) => String(w.text || "").toUpperCase().replace(/[^A-Z0-9]/g, ""));
  const out = new Set();
  parts.forEach((p, i) => {
    if (p.length >= OCR_MIN_LENGTH) out.add(p);
    // the reader sometimes splits one number into two words ("EAG 0593A")
    if (i + 1 < parts.length && (p + parts[i + 1]).length >= OCR_MIN_LENGTH) out.add(p + parts[i + 1]);
  });
  return [...out];
}

// Pick the best coil number. Prefers numbers on the saved coil list.
function ocrPickCoil(candidates) {
  const cache = typeof cacheRead === "function" ? cacheRead(COIL_CACHE_KEY) : null;
  const known = cache && cache.coils ? Object.keys(cache.coils) : [];

  // 1. Exact match, or a known coil number hidden inside longer text
  for (const c of candidates) {
    if (known.includes(c)) return { coil: c, onList: true };
  }
  for (const c of candidates) {
    const inside = known.find((k) => k.length >= OCR_MIN_LENGTH && c.includes(k));
    if (inside) return { coil: inside, onList: true };
  }

  // 2. Close match: off by one character at most (lookalikes count half)
  let best = null, bestScore = Infinity, tie = false;
  for (const c of candidates) {
    for (const k of known) {
      const d = ocrDistance(c, k);
      if (d < bestScore) { best = k; bestScore = d; tie = false; }
      else if (d === bestScore && k !== best) tie = true;
    }
  }
  if (best && bestScore <= 1 && !tie) return { coil: best, onList: true, corrected: true };

  // 3. Nothing matched the list: use the longest text that has both letters and numbers
  const mixed = candidates.filter((c) => /[A-Z]/.test(c) && /[0-9]/.test(c))
                          .sort((a, b) => b.length - a.length);
  return mixed.length ? { coil: mixed[0], onList: false } : null;
}

// Adds the button. Call once per page, after the page's HTML is loaded.
//   inputId:  the "type coil number" box
//   statusId: where to show messages
//   setStatus: the page's own setStatus(id, text, type) function
function setupReadNumber({ inputId, statusId, setStatus }) {
  const input = document.getElementById(inputId);
  const row = input.closest(".manual") || input.parentElement;

  const btn = document.createElement("button");
  btn.type = "button";
  btn.id = "readNumberBtn";
  btn.textContent = "Can't scan? Read the number";
  btn.style.cssText = "width:100%;margin-top:8px;padding:12px;font-size:16px;font-weight:600;" +
    "border-radius:10px;border:2px solid var(--ink);background:transparent;color:var(--ink);cursor:pointer";
  row.insertAdjacentElement("afterend", btn);

  btn.addEventListener("click", async () => {
    const frame = ocrGrabFrame();
    if (!frame) {
      setStatus(statusId, "Camera isn't on. Allow camera access, or type the coil number.", "error");
      return;
    }
    btn.disabled = true;
    btn.textContent = ocrWorker ? "Reading..." : "Getting reader ready (first time only)...";
    try {
      const worker = await ocrGetWorker();
      btn.textContent = "Reading...";
      const { data } = await worker.recognize(frame);
      const pick = ocrPickCoil(ocrCandidates(data.words || []));
      if (!pick) {
        setStatus(statusId, "Couldn't read a coil number. Hold the phone closer and steady, avoid glare, and try again.", "error");
        return;
      }
      input.value = pick.coil;
      input.focus();
      const msg = pick.onList
        ? "Read " + pick.coil + ". Check it matches the label, then tap the button next to it."
        : "Read " + pick.coil + ", but it's not on the saved coil list. Check it carefully, fix any wrong letters, then tap the button next to it.";
      setStatus(statusId, msg, pick.onList ? "info" : "error");
    } catch (err) {
      setStatus(statusId, err.message || "Couldn't read the number. Type it in instead.", "error");
    } finally {
      btn.disabled = false;
      btn.textContent = "Can't scan? Read the number";
    }
  });
}
