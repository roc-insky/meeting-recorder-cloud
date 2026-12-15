const KEY = "meeting-recorder.theme";
const VALUES = new Set(["system", "light", "dark"]);
const THEME_COLOR = { light: "#F2F4F3", dark: "#0E1416" };

function read(doc) {
  try {
    const value = doc.defaultView.localStorage.getItem(KEY);
    return VALUES.has(value) ? value : "system";
  } catch {
    return "system";
  }
}

function effective(doc, value) {
  if (value !== "system") return value;
  return doc.defaultView.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function initTheme(doc = document) {
  const select = doc.getElementById("theme-select");
  const meta = doc.querySelector('meta[name="theme-color"]');
  let value = read(doc);

  const paint = () => {
    doc.documentElement.dataset.theme = value;
    const scheme = effective(doc, value);
    if (meta) meta.content = THEME_COLOR[scheme];
    if (select) select.value = value;
  };
  const save = (next) => {
    if (!VALUES.has(next)) return;
    value = next;
    try {
      doc.defaultView.localStorage.setItem(KEY, value);
    } catch {
      // 隐私模式下写不进去也不影响本次会话。
    }
    paint();
  };

  paint();
  const onChange = (event) => save(event.target.value);
  const onStorage = (event) => {
    if (event.key !== KEY || !VALUES.has(event.newValue)) return;
    value = event.newValue;
    paint();
  };
  const media = doc.defaultView.matchMedia("(prefers-color-scheme: dark)");
  const onScheme = () => paint();
  if (select) select.addEventListener("change", onChange);
  doc.defaultView.addEventListener("storage", onStorage);
  media.addEventListener("change", onScheme);

  return () => {
    if (select) select.removeEventListener("change", onChange);
    doc.defaultView.removeEventListener("storage", onStorage);
    media.removeEventListener("change", onScheme);
  };
}
