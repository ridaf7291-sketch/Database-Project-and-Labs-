-- =====================================================================
--  QuietSpot - Study Space Finder
-- =====================================================================

CREATE DATABASE quietspot_db CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE quietspot_db;

-- =====================================================================
--  SECTION 1: TABLES
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1) Users  : every person who uses the system (student, owner, admin)
-- ---------------------------------------------------------------------
CREATE TABLE Users (
    user_id        INT AUTO_INCREMENT PRIMARY KEY,
    full_name      VARCHAR(100)  NOT NULL,
    email          VARCHAR(150)  NOT NULL,
    password_hash  VARCHAR(255)  NOT NULL,          
    phone          VARCHAR(20)   NULL,
    university     VARCHAR(100)  NULL,
    role           ENUM('Student','Place_Owner','Admin') NOT NULL DEFAULT 'Student',
    created_at     TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_users_email UNIQUE (email)          -- same email cannot register twice
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- 2) Places : study locations (library, cafe, co-working space ...)
-- ---------------------------------------------------------------------
CREATE TABLE Places (
    place_id      INT AUTO_INCREMENT PRIMARY KEY,
    owner_id      INT           NULL,                 -- Place_Owner who manages this place
    name          VARCHAR(120)  NOT NULL,
    description   TEXT          NULL,
    address       VARCHAR(255)  NOT NULL,
    city          VARCHAR(60)   NOT NULL,
    latitude      DECIMAL(9,6)  NULL,
    longitude     DECIMAL(9,6)  NULL,
    noise_level   ENUM('Silent','Quiet','Moderate') NOT NULL DEFAULT 'Quiet',
    opening_time  TIME          NOT NULL,
    closing_time  TIME          NOT NULL,
    total_seats   INT           NOT NULL,
    image_url     VARCHAR(255)  NULL,
    created_at    TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chk_places_seats CHECK (total_seats > 0),
    CONSTRAINT fk_places_owner FOREIGN KEY (owner_id)
        REFERENCES Users(user_id) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- 3) Facilities : things a place can offer (Wi-Fi, AC, plugs ...)
-- ---------------------------------------------------------------------
CREATE TABLE Facilities (
    facility_id    INT AUTO_INCREMENT PRIMARY KEY,
    facility_name  VARCHAR(60)  NOT NULL,
    icon           VARCHAR(50)  NULL,                 -- icon name used by frontend
    CONSTRAINT uq_facility_name UNIQUE (facility_name)
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- 4) Place_Facilities : JUNCTION table (Places <-> Facilities, Many-to-Many)
-- ---------------------------------------------------------------------
CREATE TABLE Place_Facilities (
    place_id     INT NOT NULL,
    facility_id  INT NOT NULL,
    PRIMARY KEY (place_id, facility_id),             
    CONSTRAINT fk_pf_place FOREIGN KEY (place_id)
        REFERENCES Places(place_id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_pf_facility FOREIGN KEY (facility_id)
        REFERENCES Facilities(facility_id) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- 5) Availability : seats per place, per date, per time slot
-- ---------------------------------------------------------------------
CREATE TABLE Availability (
    availability_id  INT AUTO_INCREMENT PRIMARY KEY,
    place_id         INT   NOT NULL,
    slot_date        DATE  NOT NULL,
    start_time       TIME  NOT NULL,
    end_time         TIME  NOT NULL,
    total_seats      INT   NOT NULL,                  -- seats offered in this slot
    seats_available  INT   NOT NULL,                  -- seats still free (goes down on booking)
    CONSTRAINT uq_slot UNIQUE (place_id, slot_date, start_time),
    CONSTRAINT chk_slot_time  CHECK (end_time > start_time),
    CONSTRAINT chk_slot_seats CHECK (total_seats > 0
                                     AND seats_available >= 0
                                     AND seats_available <= total_seats),
    CONSTRAINT fk_avail_place FOREIGN KEY (place_id)
        REFERENCES Places(place_id) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- 6) Bookings : a student reserves seats in one Availability slot
-- ---------------------------------------------------------------------
CREATE TABLE Bookings (
    booking_id       INT AUTO_INCREMENT PRIMARY KEY,
    user_id          INT  NOT NULL,
    availability_id  INT  NOT NULL,
    seats_booked     INT  NOT NULL DEFAULT 1,
    status           ENUM('Confirmed','Cancelled','Completed') NOT NULL DEFAULT 'Confirmed',
    booked_at        TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chk_booking_seats CHECK (seats_booked >= 1),
    CONSTRAINT fk_booking_user FOREIGN KEY (user_id)
        REFERENCES Users(user_id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_booking_avail FOREIGN KEY (availability_id)
        REFERENCES Availability(availability_id) ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- 7) Reviews : rating (1 to 5) + comment, one review per user per place
-- ---------------------------------------------------------------------
CREATE TABLE Reviews (
    review_id   INT AUTO_INCREMENT PRIMARY KEY,
    user_id     INT      NOT NULL,
    place_id    INT      NOT NULL,
    rating      TINYINT  NOT NULL,
    comment     TEXT     NULL,
    created_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chk_rating_1_to_5 CHECK (rating BETWEEN 1 AND 5),   -- only 1,2,3,4,5 allowed
    CONSTRAINT uq_one_review_per_user_place UNIQUE (user_id, place_id),
    CONSTRAINT fk_review_user FOREIGN KEY (user_id)
        REFERENCES Users(user_id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_review_place FOREIGN KEY (place_id)
        REFERENCES Places(place_id) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- BONUS) Favorites : "save favorite places" feature 
--        Users <-> Places Many-to-Many
-- ---------------------------------------------------------------------
CREATE TABLE Favorites (
    user_id   INT NOT NULL,
    place_id  INT NOT NULL,
    saved_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, place_id),
    CONSTRAINT fk_fav_user FOREIGN KEY (user_id)
        REFERENCES Users(user_id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_fav_place FOREIGN KEY (place_id)
        REFERENCES Places(place_id) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB;

-- =====================================================================
--  SECTION 2: TRIGGERS  (overbooking protection + automatic seat update)
-- =====================================================================
DELIMITER $$

-- Runs BEFORE every new booking is saved.
-- Step 1: try to reduce seats_available by seats_booked, ONLY IF enough seats exist.
-- Step 2: if no row was changed -> seats are not enough -> block the booking.
-- (Ek hi UPDATE mein check + minus hota hai, is liye 2 students ek saath
--  bhi book karein to overbooking nahi hoti.)
CREATE TRIGGER trg_booking_before_insert
BEFORE INSERT ON Bookings
FOR EACH ROW
BEGIN
    IF NEW.status = 'Confirmed' THEN
        UPDATE Availability
           SET seats_available = seats_available - NEW.seats_booked
         WHERE availability_id = NEW.availability_id
           AND seats_available >= NEW.seats_booked;

        IF ROW_COUNT() = 0 THEN
            SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'No seats available';
        END IF;
    END IF;
END$$

-- When a Confirmed booking is cancelled, give the seats back.
CREATE TRIGGER trg_booking_after_update
AFTER UPDATE ON Bookings
FOR EACH ROW
BEGIN
    IF OLD.status = 'Confirmed' AND NEW.status = 'Cancelled' THEN
        UPDATE Availability
           SET seats_available = seats_available + OLD.seats_booked
         WHERE availability_id = OLD.availability_id;
    END IF;
END$$

-- If a Confirmed booking row is deleted, give the seats back as well.
CREATE TRIGGER trg_booking_after_delete
AFTER DELETE ON Bookings
FOR EACH ROW
BEGIN
    IF OLD.status = 'Confirmed' THEN
        UPDATE Availability
           SET seats_available = seats_available + OLD.seats_booked
         WHERE availability_id = OLD.availability_id;
    END IF;
END$$

DELIMITER ;

-- =====================================================================
--  SECTION 3: VIEW  (average rating of every place)
-- =====================================================================
CREATE VIEW Place_Ratings AS
SELECT  p.place_id,
        p.name,
        ROUND(AVG(r.rating), 1) AS avg_rating,
        COUNT(r.review_id)      AS total_reviews
FROM Places p
LEFT JOIN Reviews r ON r.place_id = p.place_id
GROUP BY p.place_id, p.name;

-- =====================================================================
--  SECTION 4: SAMPLE DATA
--   Real hashes will be created by the backend using bcrypt.)
-- =====================================================================

-- 5 Users
INSERT INTO Users (full_name, email, password_hash, phone, university, role) VALUES
('Ali Raza',      'ali.raza@example.com',    '$2b$10$dummyhashAliRazaxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',  '0300-1111111', 'Riphah International University', 'Student'),
('Sana Khan',     'sana.khan@example.com',   '$2b$10$dummyhashSanaKhanxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',  '0301-2222222', 'NUST',                          'Student'),
('Hamza Ahmed',   'hamza.ahmed@example.com', '$2b$10$dummyhashHamzaAhmedxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',  '0302-3333333', 'FAST-NUCES',                    'Student'),
('Ayesha Malik',  'ayesha.malik@example.com','$2b$10$dummyhashAyeshaMalikxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',  '0303-4444444', NULL,                            'Place_Owner'),
('Usman Tariq',   'admin@quietspot.com',     '$2b$10$dummyhashUsmanTariqxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',  '0304-5555555', NULL,                            'Admin');

-- 8 Places
INSERT INTO Places (owner_id, name, description, address, city, latitude, longitude, noise_level, opening_time, closing_time, total_seats, image_url) VALUES
(4, 'Pindi Quiet Library Hub',   'Silent reading hall with individual desks.',            'Saddar Road',          'Rawalpindi', 33.597000, 73.047000, 'Silent',   '08:00:00', '22:00:00', 60, 'images/pindi-library.jpg'),
(4, 'Margalla Study Lounge',     'Bright lounge with a view, good for group revision.',   'F-6 Markaz',           'Islamabad',  33.729000, 73.079000, 'Quiet',    '09:00:00', '23:00:00', 40, 'images/margalla-lounge.jpg'),
(4, 'Saddar Book Cafe',          'Cozy cafe with bookshelves and soft music.',            'Bank Road, Saddar',    'Rawalpindi', 33.598000, 73.049000, 'Moderate', '10:00:00', '00:00:00', 30, 'images/book-cafe.jpg'),
(4, 'Bahria Silent Study Pods',  'Private soundproof pods for focused work.',             'Bahria Town Phase 4',  'Rawalpindi', 33.521000, 73.113000, 'Silent',   '07:00:00', '23:00:00', 16, 'images/study-pods.jpg'),
(5, 'Blue Area Co-Working Space','Professional co-working desks with meeting rooms.',     'Jinnah Avenue',        'Islamabad',  33.710000, 73.056000, 'Quiet',    '08:00:00', '21:00:00', 80, 'images/blue-area-cowork.jpg'),
(5, 'Satellite Town Reading Room','Community reading room, very calm in the mornings.',   'Satellite Town',       'Rawalpindi', 33.634000, 73.066000, 'Silent',   '09:00:00', '20:00:00', 25, 'images/reading-room.jpg'),
(5, 'F-7 Green Cafe Study Corner','Garden cafe with a dedicated study corner.',           'F-7 Markaz',           'Islamabad',  33.719000, 73.057000, 'Moderate', '10:00:00', '23:30:00', 20, 'images/green-cafe.jpg'),
(5, 'University Road Study Hall','Large hall used by students during exam season.',       'University Road',      'Lahore',     31.520000, 74.358000, 'Quiet',    '08:00:00', '22:00:00', 50, 'images/study-hall.jpg');

-- 6 Facilities
INSERT INTO Facilities (facility_name, icon) VALUES
('Wi-Fi',            'wifi'),
('Power Outlets',    'plug'),
('Air Conditioning', 'snowflake'),
('Coffee & Snacks',  'coffee'),
('Printing',         'printer'),
('Silent Zone',      'volume-off');

-- 10 Place_Facilities
INSERT INTO Place_Facilities (place_id, facility_id) VALUES
(1, 1), (1, 2), (1, 3),
(2, 1), (2, 4),
(3, 1), (3, 4),
(4, 6),
(5, 1), (5, 5);

-- 8 Availability (one slot per place; seats_available starts equal to total_seats,
-- the booking trigger will reduce it when bookings below are inserted)
INSERT INTO Availability (place_id, slot_date, start_time, end_time, total_seats, seats_available) VALUES
(1, '2026-12-01', '09:00:00', '12:00:00', 20, 20),
(2, '2026-12-01', '09:00:00', '12:00:00', 15, 15),
(3, '2026-12-02', '10:00:00', '13:00:00', 12, 12),
(4, '2026-12-02', '14:00:00', '17:00:00',  8,  8),
(5, '2026-12-03', '09:00:00', '12:00:00', 25, 25),
(6, '2026-12-03', '15:00:00', '18:00:00', 10, 10),
(7, '2026-12-04', '10:00:00', '13:00:00', 10, 10),
(8, '2026-12-04', '14:00:00', '17:00:00', 20, 20);

-- 5 Bookings  (trigger automatically reduces seats_available for Confirmed ones)
INSERT INTO Bookings (user_id, availability_id, seats_booked, status) VALUES
(1, 1, 2, 'Confirmed'),   -- Ali  books 2 seats  -> slot 1: 20 -> 18
(2, 1, 3, 'Confirmed'),   -- Sana books 3 seats  -> slot 1: 18 -> 15
(3, 3, 1, 'Confirmed'),   -- Hamza books 1 seat  -> slot 3: 12 -> 11
(1, 4, 2, 'Confirmed'),   -- Ali  books 2 seats  -> slot 4:  8 -> 6
(2, 5, 1, 'Cancelled');   -- Sana cancelled one  -> slot 5 stays 25

-- 5 Reviews
INSERT INTO Reviews (user_id, place_id, rating, comment) VALUES
(1, 1, 5, 'Very silent and clean. Best place to prepare for exams.'),
(2, 1, 4, 'Good desks and plugs, gets crowded after 5 pm.'),
(3, 2, 4, 'Nice view and fast Wi-Fi, slightly noisy near the counter.'),
(1, 3, 5, 'Great coffee and calm music, perfect for assignments.'),
(2, 4, 3, 'Pods are quiet but a bit small.');

-- Bonus: Favorites
INSERT INTO Favorites (user_id, place_id) VALUES
(1, 1), (1, 3), (2, 1), (3, 5);

-- =====================================================================
--  SECTION 5: TEST QUERIES (run them one by one to check everything)
-- =====================================================================

-- A) Seats after bookings (slot 1 should show 15, slot 3 -> 11, slot 4 -> 6)
SELECT availability_id, place_id, slot_date, total_seats, seats_available FROM Availability;

-- B) Average rating of each place
SELECT * FROM Place_Ratings;

-- C) Places with their facilities
SELECT p.name, GROUP_CONCAT(f.facility_name SEPARATOR ', ') AS facilities
FROM Places p
LEFT JOIN Place_Facilities pf ON pf.place_id = p.place_id
LEFT JOIN Facilities f        ON f.facility_id = pf.facility_id
GROUP BY p.place_id, p.name;

-- D) Filter: places that have Wi-Fi
SELECT p.name, p.city
FROM Places p
JOIN Place_Facilities pf ON pf.place_id = p.place_id
JOIN Facilities f        ON f.facility_id = pf.facility_id
WHERE f.facility_name = 'Wi-Fi';

-- E) My bookings with place details
SELECT b.booking_id, u.full_name, p.name AS place, a.slot_date, a.start_time, a.end_time,
       b.seats_booked, b.status
FROM Bookings b
JOIN Users u         ON u.user_id = b.user_id
JOIN Availability a  ON a.availability_id = b.availability_id
JOIN Places p        ON p.place_id = a.place_id;

-- F) OVERBOOKING TEST: slot 4 has only 6 seats left, so this MUST fail
--    with error "No seats available". 
-- INSERT INTO Bookings (user_id, availability_id, seats_booked) VALUES (3, 4, 10);

-- G) RATING TEST: this MUST fail because rating is 6 (only 1 to 5 allowed).
-- INSERT INTO Reviews (user_id, place_id, rating, comment) VALUES (3, 5, 6, 'test');

-- H) UNIQUE EMAIL TEST: this MUST fail because email already exists.
-- INSERT INTO Users (full_name, email, password_hash) VALUES ('Test', 'ali.raza@example.com', 'x');

-- I) CANCEL TEST: cancelling booking 1 gives 2 seats back to slot 1 (15 -> 17).
-- UPDATE Bookings SET status = 'Cancelled' WHERE booking_id = 1;
-- SELECT seats_available FROM Availability WHERE availability_id = 1;
