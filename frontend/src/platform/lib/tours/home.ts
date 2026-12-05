// The Home tour (/home). Three steps: the search box, the strips as ONE region,
// and one card inside them. Three separate strip steps said the same thing
// three times — a new user is learning that the page is rows of cards, not
// learning each row.
import type { Tour } from "./registry";

export const homeTour: Tour = {
  id: "home",
  title: "Home",
  matches: (pathname) => pathname === "/home",
  startPath: "/home",
  steps: () => [
    {
      // The search widget; if the user removed it the step is dropped.
      element: "#home-sec-search",
      popover: {
        title: "Search your machine",
        description: "Search any file on your computer by name.",
      },
    },
    {
      // The whole measured column at once (Home's `.home-strips`), so apps,
      // playground, sessions and recents are lit as one region. It only exists
      // while no search is live — a live search unmounts it, and presentSteps
      // drops the step rather than breaking the tour.
      element: ".home-strips",
      popover: {
        title: "Everything you've been using",
        description: "Your apps, AI playground and Claude sessions live here.",
      },
    },
    {
      // The FIRST app card, not the strip: a pointer at the thing to press.
      // Plain Next on purpose — this is a "cards are pressable" aside, and
      // waiting for the click would send the user out of the tour mid-flow.
      // :not(.home-skel-card): while apps are still loading the strip shows
      // skeleton placeholders wearing the same card class, and a step pointed
      // at one spotlights a shimmer instead of an app.
      element: "#home-sec-apps .app-pcard:not(.home-skel-card)",
      popover: {
        title: "Open an app",
        description: "Click a card to open the app.",
      },
    },
  ],
};
