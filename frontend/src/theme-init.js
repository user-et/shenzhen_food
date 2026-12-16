(function () {
  try {
    var stored = localStorage.getItem('szms-theme')
    var theme = stored === 'light' || stored === 'dark'
      ? stored
      : (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
    document.documentElement.dataset.theme = theme
    document.documentElement.style.colorScheme = theme
  } catch (error) {
    document.documentElement.dataset.theme = 'light'
  }
})()
