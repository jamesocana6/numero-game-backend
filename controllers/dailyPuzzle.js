const express = require("express");
const dailyPuzzleRouter = express.Router();
const dailyPuzzles = require("../dailyPuzzles/dailyPuzzles2026.json");

const TOTAL_PUZZLES = Object.keys(dailyPuzzles).length;
const MS_PER_DAY = 1000 * 60 * 60 * 24;
const DEFAULT_TIMEZONE = "America/New_York";

function getLocalDatePartsFromTimeZone(now, timeZone) {
    const formatter = new Intl.DateTimeFormat("en-US", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    });
    const parts = formatter.formatToParts(now);
    const year = Number(parts.find((p) => p.type === "year").value);
    const month = Number(parts.find((p) => p.type === "month").value);
    const day = Number(parts.find((p) => p.type === "day").value);
    return { year, month, day };
}

function getLocalDatePartsFromOffset(now, offsetMinutes) {
    const shifted = new Date(now.getTime() - offsetMinutes * 60 * 1000);
    return {
        year: shifted.getUTCFullYear(),
        month: shifted.getUTCMonth() + 1,
        day: shifted.getUTCDate(),
    };
}

function getDayOfYear(year, month, day) {
    const startOfYear = Date.UTC(year, 0, 0);
    const currentDate = Date.UTC(year, month - 1, day);
    return Math.floor((currentDate - startOfYear) / MS_PER_DAY);
}

function formatDateISO(year, month, day) {
    const mm = String(month).padStart(2, "0");
    const dd = String(day).padStart(2, "0");
    return `${year}-${mm}-${dd}`;
}

dailyPuzzleRouter.get("/", (req, res) => {
    const now = new Date();
    const { tz, tzOffset } = req.query;
    let dateParts;

    if (typeof tz === "string" && tz.trim().length > 0) {
        try {
            dateParts = getLocalDatePartsFromTimeZone(now, tz.trim());
        } catch (err) {
            dateParts = getLocalDatePartsFromTimeZone(now, DEFAULT_TIMEZONE);
        }
    } else if (tzOffset !== undefined && tzOffset !== "") {
        const parsedOffset = Number(tzOffset);
        if (Number.isFinite(parsedOffset) && parsedOffset >= -840 && parsedOffset <= 720) {
            dateParts = getLocalDatePartsFromOffset(now, parsedOffset);
        } else {
            dateParts = getLocalDatePartsFromTimeZone(now, DEFAULT_TIMEZONE);
        }
    } else {
        dateParts = getLocalDatePartsFromTimeZone(now, DEFAULT_TIMEZONE);
    }

    const { year, month, day } = dateParts;
    const dayOfYear = getDayOfYear(year, month, day);
    const puzzleIndex = ((dayOfYear - 1) % TOTAL_PUZZLES) + 1;
    const puzzle = dailyPuzzles[String(puzzleIndex)];

    if (!puzzle) {
        return res.status(404).json({ error: "Daily puzzle not found" });
    }

    res.set("Cache-Control", "no-store");
    return res.status(200).json({
        date: formatDateISO(year, month, day),
        day: puzzleIndex,
        ...puzzle,
    });
});

module.exports = dailyPuzzleRouter;
