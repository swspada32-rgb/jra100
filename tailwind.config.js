export default {
  content: ["./index.html", "./src/**/*.js"],
  safelist: ["waku-1", "waku-2", "waku-3", "waku-4", "waku-5", "waku-6", "waku-7", "waku-8"],
  theme: {
    extend: {
      opacity: { 35: "0.35", 45: "0.45", 85: "0.85" },
      boxShadow: { xs: "0 1px 2px 0 rgb(0 0 0 / 0.05)" },
    },
  },
};
