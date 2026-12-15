// Vercel entry point. The Express app is exported instead of opening a
// long-lived listener; Vercel owns the HTTP lifecycle for each invocation.
import express from 'express'
import './env.js'
import { createApp } from './app-server.js'

const app = createApp(express())

export default app
