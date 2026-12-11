const express = require("express");
const { createServer } = require("node:http");
const { Server } = require("socket.io");
const app = express();
require("dotenv").config();
const PORT = process.env.PORT || 3005;
const mongoose = require("mongoose");
const cors = require("cors");
const session = require("express-session");
const userController = require("./controllers/users.js");
const highscoreController = require("./controllers/highscores.js");
const sessionController = require("./controllers/sessions.js");
const dailyPuzzleController = require("./controllers/dailyPuzzle.js");
const initializeSockets = require("./controllers/sockets/socketHub.js");
const cookieParser = require("cookie-parser");

const ALLOWED_ORIGINS = [
    "https://computiles.com",
    "http://localhost:3000",
    "http://192.168.1.155:3000",
];

// Wrap Express in a single HTTP server so REST routes and Socket.IO share the same port
const server = createServer(app);
const io = new Server(server, {
    cors: {
        origin: ALLOWED_ORIGINS,
        credentials: true,
    },
});

//Connect MongoDB
mongoose.connect(process.env.DATABASE_URL);

//MIDDLEWARE 
app.use(cors({ credentials: true, origin: ALLOWED_ORIGINS })); //prevent cors errors, allow configured origins
app.use(express.json()); //parse json bodies
app.use(session({
    secret: process.env.SECRET,
    resave: false,
    saveUninitialized: false,
}));
app.use(cookieParser())

app.use("/user", userController)
app.use("/highscore", highscoreController)
app.use("/signin", sessionController)
app.use("/daily-puzzle", dailyPuzzleController)
initializeSockets(io);

//ROUTE
app.get("/", (req, res) => {
    res.send("HELLO WORLD");
});

//database connection error / success
const db = mongoose.connection;
db.on("error", (err) => console.log(err.message + "we got an error connecting the DB"));
db.on("connected", () => console.log("mongo connected"));
db.on("disconnected", () => console.log("mongo disconnected"));

server.listen(PORT, () => {
    console.log(`Server listening on port ${PORT}`);
});
