const express = require("express");
const passport = require("passport");
const jwt = require("jsonwebtoken");
const authKeys = require("../lib/authKeys");

const User = require("../db/User");
const JobApplicant = require("../db/JobApplicant");
const Recruiter = require("../db/Recruiter");

const router = express.Router();

const createAuthResponse = (user) => {
  const token = jwt.sign({ _id: user._id, type: user.type }, authKeys.jwtSecretKey);
  return { token, type: user.type };
};

router.post("/signup", async (req, res) => {
  const data = req.body;
  console.log("🔐 Signup Body:", data);

  try {
    // 1. Save user credentials
    const user = new User({
      email: data.email,
      password: data.password,
      type: data.type,
    });

    await user.save();

    // 2. Save profile based on type
    let userDetails;

    if (user.type === "recruiter") {
      userDetails = new Recruiter({
        userId: user._id,
        name: data.name,
        contactNumber: data.contactNumber || "",
        bio: data.bio || "",
        profile: data.profile || "",
      });
    } else {
      userDetails = new JobApplicant({
        userId: user._id,
        name: data.name,
        education: data.education || [],
        skills: data.skills || [],
        rating: data.rating ?? -1,
        resume: data.resume || "",
        profile: data.profile || "",
      });
    }

    await userDetails.save();

    // 3. Generate JWT
    res.json(createAuthResponse(user));
  } catch (err) {
    console.error("❌ Signup Error:", err);
    res.status(400).json({ message: err.message || "Something went wrong." });
  }
});

// 🟢 Login route
// Creates or reuses a demo applicant so visitors can explore protected pages.
router.post("/guest-login", async (req, res) => {
  const guestEmail = process.env.GUEST_LOGIN_EMAIL || "guest.applicant@jobportal.demo";
  const guestPassword = process.env.GUEST_LOGIN_PASSWORD || "guest-access-only";

  try {
    let user = await User.findOne({ email: guestEmail });

    if (!user) {
      try {
        user = await new User({
          email: guestEmail,
          password: guestPassword,
          type: "applicant",
        }).save();
      } catch (err) {
        if (err.code !== 11000) {
          throw err;
        }
        user = await User.findOne({ email: guestEmail });
      }
    }

    if (!user || user.type !== "applicant") {
      return res.status(409).json({ message: "Guest account is not available." });
    }

    const profile = await JobApplicant.findOne({ userId: user._id });
    if (!profile) {
      await new JobApplicant({
        userId: user._id,
        name: "Guest Applicant",
        education: [
          {
            institutionName: "Demo University",
            startYear: 2022,
            endYear: 2025,
          },
        ],
        skills: ["React", "Node.js", "MongoDB", "JavaScript", "Communication"],
        rating: -1,
        resume: "",
        profile: "",
      }).save();
    }

    return res.json(createAuthResponse(user));
  } catch (err) {
    console.error("Guest Login Error:", err);
    return res.status(500).json({ message: "Guest login failed. Please try again." });
  }
});

router.post("/login", (req, res, next) => {
  passport.authenticate(
    "local",
    { session: false },
    function (err, user, info) {
      if (err) return next(err);
      if (!user) {
        return res.status(401).json(info);
      }

      return res.json(createAuthResponse(user));
    }
  )(req, res, next);
});

module.exports = router;
