// Sets the theme before the first paint. A file, not an inline script: the panel's content policy allows scripts from itself only.
(function () {
  var t = localStorage.getItem("catscan.theme");
  if (t === "dark" || (!t && matchMedia("(prefers-color-scheme: dark)").matches)) document.documentElement.dataset.theme = "dark";
})();
