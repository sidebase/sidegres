--
-- PostgreSQL database dump
--

\restrict OsXakWKTV0m1vcvsa6pT6VUWaZGTpfmldCe73gak8vqb4ESqoRJy7xoRcDWJM3N

-- Dumped from database version 18.7
-- Dumped by pg_dump version 18.7

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'SJIS';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: words; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.words (
    id integer NOT NULL,
    word text NOT NULL
);


--
-- Data for Name: words; Type: TABLE DATA; Schema: public; Owner: -
--

INSERT INTO public.words VALUES (1, '“ú–{Œê');
INSERT INTO public.words VALUES (2, '¶À¶Å');
INSERT INTO public.words VALUES (3, '•\Ž¦');
INSERT INTO public.words VALUES (4, 'ascii');


--
-- Name: words words_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.words
    ADD CONSTRAINT words_pkey PRIMARY KEY (id);


--
-- PostgreSQL database dump complete
--

\unrestrict OsXakWKTV0m1vcvsa6pT6VUWaZGTpfmldCe73gak8vqb4ESqoRJy7xoRcDWJM3N

