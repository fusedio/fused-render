# Using the browser tools well
trigger: browser, web page, site, browser_read, browser_click, browser_find, stuck on a page

- Read first (`browser_read`), then act by ref. A ref lasts until the next snapshot; after the person touches the page, read again.
- Not in the element list? `browser_find` the visible text (a price, a name, a label): it finds elements beyond the list's cap, including boxes with click handlers, and gives them refs.
- Results that load late: `browser_wait` with the text you expect, then read.
- A link that opens a new tab: the chat follows it; `browser_back` returns to the tab it came from.
- Passwords, card details, sign-in, captcha, a final Submit or Pay: never yours. Point at it with `browser_highlight` and a short label, and ask the person.
- When the task ends, or you had to work around something, send the Browser expert one short `expert_note`: the site, what you were doing, what worked, what failed and the way round, what you handed to the person. No personal data.
