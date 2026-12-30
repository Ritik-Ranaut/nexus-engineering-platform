import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import jwt from "jsonwebtoken";
import request from "supertest";
import { createApp } from "../src/app.js";
import { env } from "../src/config/env.js";
import { User } from "../src/models/user.model.js";

const app = createApp();
let database: MongoMemoryServer;

beforeAll(async () => {
  database = await MongoMemoryServer.create();
  await mongoose.connect(database.getUri());
});

afterEach(async () => {
  await User.deleteMany({});
});

afterAll(async () => {
  await mongoose.disconnect();
  await database.stop();
});

describe("authentication API", () => {
  it("registers a user, hashes their password, and returns no credential fields", async () => {
    const response = await request(app).post("/api/auth/register").send({
      name: "Ada Lovelace",
      email: "Ada@Example.com",
      password: "correct-horse-battery"
    });

    expect(response.status).toBe(201);
    expect(response.body.data.user.email).toBe("ada@example.com");
    expect(response.body.data.user).not.toHaveProperty("passwordHash");
    expect(response.body.data.user).not.toHaveProperty("password");
    expect(response.body).not.toHaveProperty("token");
    expect(response.headers["set-cookie"][0]).toContain("HttpOnly");

    const stored = await User.findOne({ email: "ada@example.com" }).select("+passwordHash");
    expect(stored?.passwordHash).not.toBe("correct-horse-battery");
  });

  it("rejects duplicate email addresses", async () => {
    const input = {
      name: "Ada Lovelace",
      email: "ada@example.com",
      password: "correct-horse-battery"
    };
    await request(app).post("/api/auth/register").send(input).expect(201);
    const response = await request(app).post("/api/auth/register").send(input).expect(409);
    expect(response.body.error.code).toBe("EMAIL_IN_USE");
  });

  it("validates registration input", async () => {
    const response = await request(app).post("/api/auth/register").send({
      name: "A",
      email: "not-an-email",
      password: "short"
    }).expect(400);
    expect(response.body.error.code).toBe("VALIDATION_ERROR");
  });

  it("rejects invalid credentials", async () => {
    const response = await request(app).post("/api/auth/login").send({
      email: "missing@example.com",
      password: "wrong-password"
    }).expect(401);
    expect(response.body.error.code).toBe("INVALID_CREDENTIALS");
  });

  it("logs in with valid credentials and establishes an HTTP-only session cookie", async () => {
    const credentials = {
      name: "Ada Lovelace",
      email: "ada@example.com",
      password: "correct-horse-battery"
    };
    await request(app).post("/api/auth/register").send(credentials).expect(201);
    const response = await request(app).post("/api/auth/login").send({
      email: "ADA@example.com",
      password: credentials.password
    }).expect(200);
    expect(response.body.data.user.email).toBe(credentials.email);
    expect(response.headers["set-cookie"][0]).toContain("HttpOnly");
    expect(response.body.data.user).not.toHaveProperty("passwordHash");
  });

  it("requires a token for protected profile routes", async () => {
    const response = await request(app).get("/api/auth/me").expect(401);
    expect(response.body.error.code).toBe("AUTHENTICATION_REQUIRED");
  });

  it("rejects invalid and expired tokens", async () => {
    const invalid = await request(app).get("/api/auth/me")
      .set("Cookie", "nexus_token=not-a-jwt").expect(401);
    expect(invalid.body.error.code).toBe("INVALID_TOKEN");
    const registered = await request(app).post("/api/auth/register").send({
      name: "Ada Lovelace",
      email: "ada@example.com",
      password: "correct-horse-battery"
    }).expect(201);
    const token = jwt.sign({ ver: 0 }, env.JWT_SECRET, {
      subject: registered.body.data.user.id,
      expiresIn: -1,
      issuer: "nexus-api",
      audience: "nexus-web"
    });
    const response = await request(app).get("/api/auth/me")
      .set("Cookie", `nexus_token=${token}`)
      .expect(401);
    expect(response.body.error.code).toBe("TOKEN_EXPIRED");
  });

  it("returns the profile for a valid session and revokes it on logout", async () => {
    const agent = request.agent(app);
    const registration = await agent.post("/api/auth/register").send({
      name: "Ada Lovelace",
      email: "ada@example.com",
      password: "correct-horse-battery"
    }).expect(201);

    const profile = await agent.get("/api/auth/me").expect(200);
    expect(profile.body.data.user.id).toBe(registration.body.data.user.id);
    expect(profile.body.data.user).not.toHaveProperty("passwordHash");

    await agent.post("/api/auth/logout").expect(204);
    await agent.get("/api/auth/me").expect(401);
  });

  it("handles case-insensitive duplicate emails without blocking distinct emails with the same display name", async () => {
    await request(app).post("/api/auth/register").send({
      name: "Grace Hopper",
      email: "Grace@Example.com",
      password: "correct-horse-battery"
    }).expect(201);

    const dup = await request(app).post("/api/auth/register").send({
      name: "Grace Hopper",
      email: "  grace@example.com ",
      password: "another-valid-password"
    }).expect(409);
    expect(dup.body.error.code).toBe("EMAIL_IN_USE");
    expect(dup.body.error.message.toLowerCase()).not.toContain("grace@example.com");

    // Distinct email with same display name succeeds (names are not unique)
    await request(app).post("/api/auth/register").send({
      name: "Grace Hopper",
      email: "grace2@example.com",
      password: "another-valid-password"
    }).expect(201);
  });

  it("returns 401 and clears the cookie for deleted users or non-ObjectId JWT subjects", async () => {
    const reg = await request(app).post("/api/auth/register").send({
      name: "Temp User",
      email: "temp@example.com",
      password: "correct-horse-battery"
    }).expect(201);
    const cookie = reg.headers["set-cookie"][0].split(";")[0];

    await User.deleteOne({ _id: reg.body.data.user.id });
    const deletedRes = await request(app).get("/api/auth/me").set("Cookie", cookie).expect(401);
    expect(deletedRes.body.error.code).toBe("INVALID_SESSION");
    expect(deletedRes.headers["set-cookie"][0]).toContain("nexus_token=;");

    const badSubToken = jwt.sign({ ver: 0 }, env.JWT_SECRET, {
      subject: "not-a-valid-object-id",
      expiresIn: 300,
      issuer: "nexus-api",
      audience: "nexus-web"
    });
    const badSubRes = await request(app)
      .get("/api/auth/me")
      .set("Cookie", `nexus_token=${badSubToken}`)
      .expect(401);
    expect(badSubRes.body.error.code).toBe("INVALID_TOKEN");
    expect(badSubRes.headers["set-cookie"][0]).toContain("nexus_token=;");
  });

  it("returns 503 DATABASE_UNAVAILABLE rather than 401 when MongoDB is disconnected", async () => {
    const reg = await request(app).post("/api/auth/register").send({
      name: "Session User",
      email: "session-db@example.com",
      password: "correct-horse-battery"
    }).expect(201);
    const cookie = reg.headers["set-cookie"][0].split(";")[0];

    await mongoose.disconnect();
    try {
      const meRes = await request(app).get("/api/auth/me").set("Cookie", cookie).expect(503);
      expect(meRes.body.error.code).toBe("DATABASE_UNAVAILABLE");

      const regRes = await request(app).post("/api/auth/register").send({
        name: "Offline User",
        email: "offline@example.com",
        password: "correct-horse-battery"
      }).expect(503);
      expect(regRes.body.error.code).toBe("DATABASE_UNAVAILABLE");

      const loginRes = await request(app).post("/api/auth/login").send({
        email: "session-db@example.com",
        password: "correct-horse-battery"
      }).expect(503);
      expect(loginRes.body.error.code).toBe("DATABASE_UNAVAILABLE");
    } finally {
      await mongoose.connect(database.getUri());
    }

    // Session restores cleanly once DB reconnects
    const restored = await request(app).get("/api/auth/me").set("Cookie", cookie).expect(200);
    expect(restored.body.data.user.email).toBe("session-db@example.com");
  });

  it("reports passive session status without 401 console errors while keeping /me strictly protected", async () => {
    const anonSession = await request(app).get("/api/auth/session").expect(200);
    expect(anonSession.body.data).toEqual({ authenticated: false, user: null });

    const reg = await request(app).post("/api/auth/register").send({
      name: "Session Check User",
      email: "session-check@example.com",
      password: "correct-horse-battery"
    }).expect(201);
    const cookie = reg.headers["set-cookie"][0].split(";")[0];

    const activeSession = await request(app).get("/api/auth/session").set("Cookie", cookie).expect(200);
    expect(activeSession.body.data.authenticated).toBe(true);
    expect(activeSession.body.data.user.email).toBe("session-check@example.com");

    const expiredToken = jwt.sign({ ver: 0 }, env.JWT_SECRET, {
      subject: reg.body.data.user.id,
      expiresIn: -1,
      issuer: "nexus-api",
      audience: "nexus-web"
    });
    const expiredSession = await request(app)
      .get("/api/auth/session")
      .set("Cookie", `nexus_token=${expiredToken}`)
      .expect(200);
    expect(expiredSession.body.data).toEqual({
      authenticated: false,
      user: null,
      code: "TOKEN_EXPIRED"
    });
    expect(expiredSession.headers["set-cookie"][0]).toContain("nexus_token=;");
  });
});
