const initial = window.computer.initialAppearance;
document.documentElement.dataset.theme = initial.theme;
document.documentElement.dataset.view = initial.compact ? 'compact' : 'full';
