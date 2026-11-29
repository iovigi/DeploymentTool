module.exports = {
  content: ['./public/index.html', './public/js/*.js'],
  safelist: ['badge-success', 'badge-failed', 'badge-running', 'badge-pending', 'badge-unknown'],
  theme: {
    extend: {
      colors: {
        indigo: { 50: '#eef3ff', 100: '#e1eaff', 200: '#becfff', 300: '#96affd', 400: '#728cfa',
          500: '#566ff1', 600: '#3e55d7', 700: '#3447b7', 800: '#2e3d94' },
      },
    },
  },
};
