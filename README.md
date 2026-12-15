# Prawn — Gemini Discord Companion Bot

Prawn is a shy, dry, but warm AI companion and assistant running inside Discord, built with TypeScript, Express, Vite/React, the `@google/genai` SDK, and `discord.js`.

---

## Prerequisites

- **Node.js** (v18+ recommended)
- **Bun** or **npm**
- A **Google AI Studio** account and API key (`GEMINI_API_KEY`)
- A **Discord Developer Portal** application and bot token (`DISCORD_BOT_TOKEN`)
- *(Optional)* An **Upstash Redis** database for cloud-synced bot state (`UPSTASH_REDIS_REST_URL` & `UPSTASH_REDIS_REST_TOKEN`)

---

## Setup & Installation Guide

### 1. Clone the Repository
Clone this repository to your local machine:
```bash
git clone <your-repository-url>
cd <repository-folder>
```

### 2. Install Dependencies
Install the required package dependencies:
```bash
npm install
```
*(or `bun install`)*

### 3. Configure Environment Variables
Copy `.env.example` to `.env`:
```bash
cp .env.example .env
```

Open `.env` in your text editor and fill in your credentials:

- **`GEMINI_API_KEY`**: Your Google AI Studio API key.
- **`DISCORD_BOT_TOKEN`**: Your Discord bot token from the [Discord Developer Portal](https://discord.com/developers/applications).
- **`OWNER_ID`**: Your personal Discord user ID (the bot will only respond to messages from this ID).
- **`DASHBOARD_TOKEN`**: A secure random secret string protecting your web dashboard API endpoints.
- **`UPSTASH_REDIS_REST_URL` & `UPSTASH_REDIS_REST_TOKEN`** *(Optional)*: If you want durable cloud storage for tasks, reminders, and chat history across server restarts, create a free database at [Upstash Redis](https://upstash.com/) and paste your REST URL and token here. If left blank, state is saved locally in `data/bot-state.json`.

---

## Discord Bot Configuration

1. Go to the [Discord Developer Portal](https://discord.com/developers/applications).
2. Create a new application and go to the **Bot** tab.
3. Enable **Message Content Intent** under Privileged Gateway Intents (required for the bot to read messages).
4. Copy your **Bot Token** and paste it into `.env` as `DISCORD_BOT_TOKEN`.
5. Go to **OAuth2 > URL Generator**, select `bot` scope, and give it permissions:
   - **Send Messages**
   - **Read Messages/View Channels**
   - **Read Message History**
6. Open the generated invite URL to add the bot to your Discord server.

---

## Running the Application

### Development Mode (with hot-reload and Vite middleware)
```bash
npm run dev
```
This starts the development server on `http://localhost:3000`.

### Production Build & Start
```bash
npm run build
npm start
```

---

## Data Privacy & Safety

- All conversation history, reminders, tasks, and memories are stored locally in `data/bot-state.json` (which is excluded via `.gitignore`).
- When cloning or sharing the project, your personal data and tokens remain completely private.
