# Attachments and Files

## Sub-features

Attach files and images to a message. The **Files** page lists the identity
files and the saved attachments.

## How to get to it (user POV)

The composer's **Add** (+) menu → **Attach a file**. In an Android browser
with `showOpenFilePicker`, it shows **Photos**, **Take a photo** and
**Files** instead. **Files** is under the Goblin panel's
**Library** tab. Direct: `${URL}files`.

## Driving it with agent-browser

```sh
ab upload 'input[type=file]' /path/to/report.txt /path/to/pic.png
ab click 'button[aria-label="Send"]'
```

Proof: before the send, an image shows above the text, and also as a chip at
the cursor if the message has words. Any other file is only a chip. Deleting an
image's chip keeps the image; × removes both and asks first. The sent message
shows each chip at its place and other images under the text, and `${URL}files` lists both with size and type. An empty file is refused
with "failed to upload: the file is empty" above the box. Open **SOUL.md** to
read it; **‹ Files** goes back.

## Android split attach items

Set an Android Chrome user agent at launch. The flag only applies when the
browser launches, so close an open session first:

```sh
ab close
ab open --user-agent 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36' "$URL"
```

The **Add** (+) menu shows Photos, Take a photo, Files and Invoke a skill,
and the message editor shows Photos, Camera, Files and Skill. Photos and
Take a photo click hidden file inputs, so `ab upload` can fill them.
Headless Chromium cannot show Android's own photo picker, camera or file
picker; the opened native sheets are not visible and Files cannot complete
its picker. Close the session before reopening without the flag to get the
single Attach a file item back.
