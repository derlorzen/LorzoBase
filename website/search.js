const input = document.getElementById("query");
const results = document.getElementById("results");
const statusLine = document.getElementById("status");
function search() {
  results.replaceChildren();
  const q = input.value.trim().toLowerCase();
  statusLine.textContent = "";
  if (!q) return;
  const matches = window.handbook
    .filter(([title, , text]) =>
      q.split(/\s+/).every((word) => (title.toLowerCase() + " " + text).includes(word)),
    )
    .sort((a, b) => Number(b[0].toLowerCase().includes(q)) - Number(a[0].toLowerCase().includes(q)));
  statusLine.textContent = matches.length ? matches.length + " results" : "No results. Try a shorter term.";
  for (const [title, href] of matches) {
    const a = document.createElement("a");
    a.textContent = title;
    a.href = href;
    results.append(a);
  }
}
input.addEventListener("input", search);
input.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    input.value = "";
    search();
  }
});
search();
