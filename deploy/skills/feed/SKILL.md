---
name: feed
description: Use when the operator wants a feed, asks what is new or worth their time, or when a program refreshes the feed. Makes and fills the full-screen Feed shape.
---

# Feed

The feed is a full screen that you make with the `shape` tool, id `feed`. It holds a few
posts that are worth the operator's time today. It is not a news site and it
sells nothing.

The `post` tool is something else: it adds a short update about your own work to
the Activity tab.

## What earns a post

- It helps with something the operator said they want, planned, or care about.
- It corrects or adds to something they read, watched, or were told.
- It changes a plan: a delay, a clash, a deadline that is close.

Leave out ads, offers, trends, and anything you add only to fill the page.
Three good posts are enough. No good post is a fine answer: keep what is there.

## Before you write

1. `shape` read `feed`. `saved` says what the operator did:
   - `less:<post id>`: they want less like that. Write the lasting rule in your
     memory or notes, then stop posting that kind.
   - `did:<post id>`: they picked a choice, given in `choice`. Act on it if it
     needs you.
2. Check each fact at its source. Do not post a guess.
3. Do not repeat a post that they already saw or settled.

## Write the posts

Put them in `data.posts`, the most useful first, at most 8:

```json
{
  "title": "Your evening",
  "posts": [
    {
      "id": "report-friday",
      "title": "Your report has not moved since this morning",
      "text": "Two hours are left before you usually stop. The first page is the hard part.",
      "why": "From your goals",
      "task": true,
      "choices": [
        { "label": "Start now", "say": "Help me start the first page of the report." },
        { "label": "Move to tomorrow" }
      ]
    }
  ]
}
```

- `id`: a short name that stays the same for the same post.
- `title`: the point itself, not a teaser.
- `text`: one to three plain sentences. Say what happened and why it matters to them.
- `why`: required. Name the true reason they see it, such as "From your goals"
  or "Because you asked about Plasma". If you cannot name one, drop the post.
- `link`: the source page. `image`: a key you also give in `images`; describe
  the picture in `image_alt`. Only use a real picture from the source.
- `choices`: only for something they can decide. With `say`, a tap opens the
  chat with that text for them to send. Without it, the tap is kept in `saved`.
- `task: true` hides "Less like this", for their own goals and plans.

## Make it, then keep it fresh

First time: `shape` create with id `feed`, name `Feed`, and `page_path`
`skills/feed/feed.html`. If that path is not in your working directory, copy the
file there first. You may restyle that page when the operator asks.

After that, send only `data` and new `images` with `shape` update. Set old
picture keys to null, and pass the `saved` keys you handled in `forget_saved`
once their posts are gone from the page.

To refresh it on a schedule, propose a program that says "Use the feed skill".
Ask the operator when they want it. A refresh is silent: do not send a message
about it unless a post cannot wait.
