+++
title = "How to back up your digital life (the 3-2-1 rule for normal people)"
description = "Why iCloud and Google Drive sync are not true backups, how the 3-2-1 backup rule works for everyday photos and documents, and the one restore test to run."
date = 2026-12-04T10:45:00-05:00

[taxonomies]
tags = ["reliability", "security"]

[extra]
noindex = true
seo_title = "The 3-2-1 Backup Rule Explained for Normal People"
kind = "guide"
related = ["passwords-2fa-and-passkeys-explained", "how-to-spot-phishing-scam-links-and-fake-websites", "ai-privacy-what-is-safe-to-paste-into-chatbots"]

[[extra.faqs]]
q = "Isn't iCloud Photos or Google Drive already a backup?"
a = "No—they are sync services first. Sync is convenient for seeing files on every device, but if you accidentally delete a folder, get hit by ransomware, or get locked out of your cloud account, that deletion or lockout affects your synced copy too."

[[extra.faqs]]
q = "How much does a good personal backup setup cost?"
a = "For most people, one external USB SSD ($60–$100 one-time) plus an automated cloud backup plan (~$7–$10/month) covers every photo, tax record, and personal document you own."

[[extra.faqs]]
q = "What is the biggest mistake people make with backups?"
a = "Never testing a restore. An untested backup is just a hope—once or twice a year, try restoring one random photo and one document from your backup to prove it actually works and you still know the encryption password."
+++

Almost nobody wakes up excited to configure backups. People set up backups the week *after* a laptop falls off a kitchen counter, a phone gets stolen on vacation, or a cloud account gets suspended out of the blue with ten years of family photos inside.

Here is the uncomfortable truth most people learn too late: **sync is not a backup.**

## Why iCloud, Google Drive, and Dropbox sync can still fail you

A **sync service** keeps every device looking identical. That is wonderful when you edit a file on your laptop and open it on your phone—and terrible when something goes wrong:

- If you accidentally delete a folder and do not notice for 45 days (past the 30-day trash window), it vanishes everywhere.
- If malware encrypts files on your computer, sync dutifully uploads the scrambled files over your clean ones.
- If an automated fraud filter locks your Apple or Google account, losing access to one login can lock you out of your photos, email, and documents all at once.

A true **backup** is an independent, versioned copy that stays safe even if your main device dies *or* your main cloud account locks up.

## The 3-2-1 rule, translated to normal life

Storage engineers have used the **3-2-1 rule** for decades because it handles almost every real-world disaster without needing complex gear:

```text
3 copies of anything you would cry over losing
├── Copy 1: Your live laptop / phone (where you use it)
├── Copy 2: A local external drive at home (fast, independent, no internet needed)
└── Copy 3: An off-site cloud backup (survives fire, flood, or theft at home)
```

In short:
- **3** total copies of your important data.
- **2** different kinds of storage (e.g., your laptop + an external SSD, not two folders on the same disk).
- **1** copy stored **off-site** (in a separate cloud backup service or a drive kept at a trusted relative's house).

## You do NOT need to back up everything

Trying to back up 2 terabytes of movies, downloaded installers, and old Zoom recordings makes backups slow and expensive. Separate what is **irreplaceable** from what can be re-downloaded:

| Category | Examples | Needs 3-2-1 backup? |
|---|---|---|
| **Irreplaceable personal files** | Family photos & videos, tax returns, IDs/scans, personal notes, creative work, password vault export | **Yes—non-negotiable** |
| **Work / business records** | Invoices, contracts, client files, source code | **Yes** |
| **Replaceable files** | Apps, games, movies, Spotify downloads, browser caches | **No** (re-download anytime) |

For most households, everything truly irreplaceable fits well under 200–500 GB.

## A simple setup you can finish this weekend

### 1. Local copy (Copy 2)
Buy one reliable external USB SSD (1 TB or 2 TB) and turn on automatic local backups:

- **Mac:** Plug it in and enable **Time Machine** (turn on encryption and save the password in your password manager).
- **Windows:** Use **File History** or a simple scheduled backup tool to mirror your Documents, Pictures, and Desktop folders.

Keep the drive plugged in once a week—or leave it on your desk if you use a desktop.

### 2. Off-site copy (Copy 3)
Add one dedicated, automatic **cloud backup** service (separate from your main phone sync), such as Backblaze Personal Backup, or encrypted cloud storage with versioning.

If your photos live only in iCloud Photos or Google Photos, export a full copy once or twice a year (via **Apple Data & Privacy** or **Google Takeout**) onto your external drive so one locked account can never erase a decade of memories.

### 3. The emergency paper folder
Two things should exist outside every computer:

1. Your **password manager master passphrase** and **2FA recovery codes** (see [passwords, 2FA, and passkeys in plain English](@/posts/passwords-2fa-and-passkeys-explained.md)).
2. Your **backup encryption key**, if your local or cloud backup is encrypted.

## The 2-minute rule that makes backups real: test one restore

In engineering, we have a simple rule: **an untested backup does not exist.** Hard drives silently corrupt, encryption passwords get forgotten, and backup apps quietly pause after an OS update.

Put a repeating reminder on your calendar every six months:

1. Check that your local drive and cloud backup both ran within the last 7 days.
2. Pick **one random photo** and **one PDF** from a year ago and actually restore them to your Desktop.
3. Open both files to confirm they are readable.

If those two files open cleanly, you can spill coffee on your laptop tomorrow morning and smile through it.

## Frequently asked questions

**Isn't iCloud Photos or Google Drive already a backup?**
No—they are sync services first. Sync is convenient for seeing files on every device, but if you accidentally delete a folder, get hit by ransomware, or get locked out of your cloud account, that deletion or lockout affects your synced copy too.

**How much does a good personal backup setup cost?**
For most people, one external USB SSD ($60–$100 one-time) plus an automated cloud backup plan (~$7–$10/month) covers every photo, tax record, and personal document you own.

**What is the biggest mistake people make with backups?**
Never testing a restore. An untested backup is just a hope—once or twice a year, try restoring one random photo and one document from your backup to prove it actually works and you still know the encryption password.
