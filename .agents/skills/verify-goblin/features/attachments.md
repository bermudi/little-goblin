# Attachments and Files

## Sub-features

Attach files and images to a message. The **Files** page lists the identity
files and the saved attachments.

## How to get to it (user POV)

The composer's **Attach** button. **Files** is under the Goblin panel's
**Library** tab. Direct: `${URL}files`.

## Driving it with agent-browser

```sh
ab upload 'input[type=file]' /path/to/report.txt /path/to/pic.png
ab click 'button[aria-label="Send"]'
```

Proof: each file is a chip in the sent message, an image also shows as a
tile, and `${URL}files` lists both with size and type. An empty file is refused
with "failed to upload: the file is empty" above the box. Open **SOUL.md** to
read it; **‹ Files** goes back.
