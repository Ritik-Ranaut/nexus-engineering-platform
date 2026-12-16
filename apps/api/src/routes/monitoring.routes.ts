import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import { requireAuth } from "../middleware/auth.middleware.js";
import { overview, reportClientError } from "../controllers/monitoring.controller.js";
import { env } from "../config/env.js";

const router = Router();
const clientErrorRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  skip: () => env.NODE_ENV === "test",
  message: { error: { code: "RATE_LIMITED", message: "Too many error reports" } }
});

router.use(requireAuth);
router.get("/overview", overview);
router.post("/errors", clientErrorRateLimit, reportClientError);

export default router;
